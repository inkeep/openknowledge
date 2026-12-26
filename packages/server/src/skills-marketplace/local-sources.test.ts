import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillRegistryUnreachableError } from '@inkeep/openknowledge-core';
import * as coreServer from '@inkeep/openknowledge-core/server';
import { parseSkillDir, WebsiteSkillPolicyError } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { gitReadExecutables } from '../../../core/src/git/git-executable.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import type { LocalSkillSources, SourceSkillResult } from '../skills-served/local-skill-sources.ts';
import { acquireStudioSkill, skillSourceProblem } from '../skills-served/studio-marketplace.ts';
import { publicSkillFetchTransports } from './fetch-transports.test-helper.ts';
import {
  createLocalSkillImports,
  createLocalSkillSources,
  openSkillSource,
} from './local-sources.ts';

vi.mock('@inkeep/openknowledge-core/skills-catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/skills-catalog')>();
  return { ...actual, parseSkillDir: vi.fn(actual.parseSkillDir) };
});

vi.mock('../../../core/src/git/git-executable.ts', { spy: true });

let root: string;

function writeSkill(dir: string, name: string, description: string, extra = ''): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nBody of ${name}.\n`,
  );
}

const offline = (async (input: RequestInfo | URL) =>
  new Response(`no route ${String(input)}`, { status: 404 })) as typeof fetch;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-local-sources-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test('default registry routing is late-bound without replacing website admission', async () => {
  const stale = vi.fn<typeof fetch>(async () =>
    Response.json({
      files: [
        {
          path: 'SKILL.md',
          contents: '---\nname: writer\ndescription: Writes.\n---\n# Stale writer\n',
        },
      ],
      hash: 'synthetic-stale',
    }),
  );
  vi.stubGlobal('fetch', stale);
  const imports = createLocalSkillImports({ contentDir: root });
  const current = vi.fn<typeof fetch>(async (input) => {
    if (String(input) === 'https://www.skills.sh/acme/tools')
      return new Response('', { status: 404 });
    if (String(input) !== 'https://skills.sh/api/download/acme/tools/writer')
      throw new WebsiteSkillPolicyError('Unexpected synthetic registry URL');
    return Response.json({
      files: [
        {
          path: 'SKILL.md',
          contents: '---\nname: writer\ndescription: Writes.\n---\n# Current writer\n',
        },
      ],
      hash: 'synthetic',
    });
  });
  vi.stubGlobal('fetch', current);
  try {
    const acquired = await imports.sources.acquire('acme/tools', ['writer']);
    const result = acquired.results.get('writer');
    expect(result).toMatchObject({ kind: 'skill', skill: { name: 'writer' } });
    if (result?.kind !== 'skill') throw new Error('Missing acquired writer');
    expect(result.skill.skillMd).toContain('# Current writer');
    expect(stale).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('openSkillSource on a local folder', () => {
  test('an unnamed pick in a multi-skill folder asks for a name and lists the choices', async () => {
    writeSkill(join(root, 'skills', 'alpha'), 'alpha', 'A');
    writeSkill(join(root, 'skills', 'beta'), 'beta', 'B');

    const refused = await openSkillSource(root, [], offline).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(BrainOperationError);
    assert(refused instanceof BrainOperationError);
    expect(refused.problem).toMatchObject({
      status: 400,
      options: { detail: 'alpha, beta' },
    });
  });

  test('picks by folder name or frontmatter name and reports an absent name as not found', async () => {
    writeSkill(join(root, 'skills', 'react-native-skills'), 'vercel-react-native', 'RN');
    writeSkill(join(root, 'skills', 'other'), 'other', 'O');

    const opened = await openSkillSource(root, ['vercel-react-native', 'other', 'nope'], offline);
    try {
      expect({
        byFrontmatter: opened.picked.get('vercel-react-native'),
        byFolder: opened.picked.get('other'),
        absent: opened.picked.get('nope'),
      }).toEqual({
        byFrontmatter: {
          kind: 'picked',
          pick: {
            dir: join(root, 'skills', 'react-native-skills'),
            upstreamSkill: 'react-native-skills',
          },
        },
        byFolder: {
          kind: 'picked',
          pick: { dir: join(root, 'skills', 'other'), upstreamSkill: 'other' },
        },
        absent: { kind: 'not-found', name: 'nope', available: ['other', 'react-native-skills'] },
      });
    } finally {
      opened.close();
    }
  });

  test('a folder with no SKILL.md is a 404', async () => {
    await expect(openSkillSource(root, ['x'], offline)).rejects.toMatchObject({
      problem: { status: 404, title: 'No SKILL.md found in source.' },
    });
  });

  test('a git URL on a transport Node refuses is never fetched', async () => {
    await expect(openSkillSource('ftp://example.com/repo.git', [], offline)).rejects.toMatchObject({
      problem: { status: 400, title: 'Unrecognized import source.' },
    });
  });
});

describe('createLocalSkillSources', () => {
  test('default website updates cannot fall back to the registry or unrestricted transport', async () => {
    const refusal = new WebsiteSkillPolicyError('Website skills require public addresses.');
    const guarded = vi.fn().mockRejectedValue(refusal);
    const website = vi.spyOn(coreServer, 'fetchWebsiteSkill').mockImplementation(guarded);
    const unrestricted = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unrestricted fetch was used'));
    try {
      await expect(
        createLocalSkillSources().update('skills.fixture.example', [
          { name: 'local-writer', recordedSkill: 'writer' },
        ]),
      ).rejects.toBe(refusal);
      expect(guarded).toHaveBeenCalledOnce();
      expect(unrestricted).not.toHaveBeenCalled();
    } finally {
      website.mockRestore();
      unrestricted.mockRestore();
    }
  });

  test('default website acquisition uses the guarded Node transport before marketplace fallback', async () => {
    const source = 'skills.fixture.example';
    const unrestricted = vi.fn().mockRejectedValue(new Error('Unrestricted fetch was used'));
    const guarded = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/index.json')
        ? Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] })
        : new Response('---\nname: writer\ndescription: Writes notes.\n---\n\nBody.\n'),
    );
    const website = vi.spyOn(coreServer, 'fetchWebsiteSkill').mockImplementation(guarded);
    vi.stubGlobal('fetch', unrestricted);
    try {
      const imported = await createLocalSkillImports({ contentDir: root }).sources.acquire(source, [
        'writer',
      ]);
      expect(imported.results.get('writer')?.kind).toBe('skill');
      expect(guarded.mock.calls.map(([input]) => String(input))).toEqual([
        `https://${source}/.well-known/agent-skills/index.json`,
        `https://${source}/.well-known/agent-skills/writer/SKILL.md`,
      ]);
      expect(unrestricted).not.toHaveBeenCalled();
    } finally {
      website.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  test('acquires the upstream bundle with its parse hash, body and pack marker, and no file outside the source', async () => {
    const skill = join(root, 'source', 'notes');
    writeSkill(
      skill,
      'notes',
      'Plain notes.',
      'metadata:\n  pack: "plain-notes"\n  author: "Inkeep"\n',
    );
    mkdirSync(join(skill, 'references'));
    writeFileSync(join(skill, 'references', 'api.md'), '# API\n');
    writeFileSync(join(skill, 'logo.png'), Buffer.from([0x89, 0x00, 0xff]));
    writeFileSync(join(root, 'secret.txt'), 'outside the source\n');
    symlinkSync(join(root, 'secret.txt'), join(skill, 'leak.txt'));

    const acquired = await createLocalSkillSources(offline).acquire(skill, []);
    const result = acquired.results.get('');

    expect(result?.kind).toBe('skill');
    if (result?.kind !== 'skill') return;
    expect({
      name: result.skill.name,
      description: result.skill.description,
      body: result.skill.body,
      pack: result.skill.pack,
      files: result.skill.files.map((file) => file.path),
      contentHash: result.skill.contentHash,
    }).toEqual({
      name: 'notes',
      description: 'Plain notes.',
      body: '\nBody of notes.\n',
      pack: 'plain-notes',
      files: ['logo.png', 'references/api.md'],
      contentHash: parseSkillDir(skill)?.contentHash,
    });
  });

  test('discovers every skill in a folder with its frontmatter name, and none in an empty one', async () => {
    writeSkill(join(root, 'kit', 'a'), 'alpha', 'A skill');
    writeSkill(join(root, 'kit', 'b'), 'beta', 'B skill');
    mkdirSync(join(root, 'empty'));
    const sources = createLocalSkillSources(offline);

    expect({
      kit: await sources.discover(join(root, 'kit')),
      empty: await sources.discover(join(root, 'empty')),
    }).toEqual({
      kit: [
        { name: 'alpha', description: 'A skill' },
        { name: 'beta', description: 'B skill' },
      ],
      empty: [],
    });
  });

  test('a source the marketplace serves is taken from the marketplace, not cloned', async () => {
    const marketplace = (async (input: RequestInfo | URL) =>
      String(input) === 'https://skills.sh/api/download/acme/kit/writer'
        ? Response.json({
            files: [
              { path: 'SKILL.md', contents: '---\nname: writer\ndescription: W\n---\nWrite.\n' },
            ],
          })
        : new Response('missing', { status: 404 })) as typeof fetch;

    const acquired = await createLocalSkillSources(marketplace).acquire('acme/kit', ['writer']);

    expect({ publisher: acquired.publisher, writer: acquired.results.get('writer') }).toMatchObject(
      {
        publisher: undefined,
        writer: {
          kind: 'skill',
          skill: { name: 'writer', upstreamSkill: 'writer', body: 'Write.\n', files: [] },
        },
      },
    );
  });
});

test('a skills.sh URL the marketplace serves is looked up once and recorded under the source it resolves to', async () => {
  const calls: string[] = [];
  const marketplace = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://skills.sh/api/search?'))
      return Response.json({
        skills: [{ id: 'acme/kit/writer', name: 'writer', source: 'acme/kit', installs: 1 }],
      });
    if (url === 'https://skills.sh/api/download/acme/kit/writer')
      return Response.json({
        files: [{ path: 'SKILL.md', contents: '---\nname: writer\ndescription: W\n---\nWrite.\n' }],
      });
    return new Response('missing', { status: 404 });
  }) as typeof fetch;

  const acquired = await createLocalSkillSources(marketplace).acquire(
    'https://skills.sh/acme/skills/writer',
    [],
  );

  expect({
    publisher: acquired.publisher,
    searches: calls.filter((url) => url.startsWith('https://skills.sh/api/search?')).length,
    writer: acquired.results.get('')?.kind,
  }).toEqual({ publisher: 'acme', searches: 1, writer: 'skill' });
});

test('two skills named from one skills.sh URL each import their own files', async () => {
  const searches: string[] = [];
  const marketplace = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/search') {
      const name = url.searchParams.get('q') ?? '';
      searches.push(name);
      return Response.json({
        skills: [{ id: `acme/kit/${name}`, name, source: 'acme/kit', installs: 1 }],
      });
    }
    const download = /^\/api\/download\/acme\/kit\/(writer|reader)$/.exec(url.pathname);
    if (download)
      return Response.json({
        files: [
          {
            path: 'SKILL.md',
            contents: `---\nname: ${download[1]}\ndescription: D\n---\n${download[1]} body\n`,
          },
        ],
      });
    return new Response('missing', { status: 404 });
  }) as typeof fetch;

  const acquired = await createLocalSkillSources(marketplace).acquire(
    'https://skills.sh/acme/skills/writer',
    ['writer', 'reader'],
  );

  const imported = (name: string) => {
    const result = acquired.results.get(name);
    return result?.kind === 'skill' ? [result.skill.upstreamSkill, result.skill.body] : result;
  };
  expect({ searches, writer: imported('writer'), reader: imported('reader') }).toEqual({
    searches: ['writer', 'reader'],
    writer: ['writer', 'writer body\n'],
    reader: ['reader', 'reader body\n'],
  });
});

test('an update of a skill the marketplace renamed asks for the new name, as the Node update does', async () => {
  const searches: string[] = [];
  const marketplace = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/search') {
      const name = url.searchParams.get('q') ?? '';
      searches.push(name);
      return Response.json({
        skills:
          name === 'note-taking'
            ? [{ id: 'acme/kit/note-taking', name, source: 'acme/kit', installs: 1 }]
            : [],
      });
    }
    if (url.pathname === '/api/download/acme/kit/note-taking')
      return Response.json({
        files: [
          { path: 'SKILL.md', contents: '---\nname: note-taking\ndescription: N\n---\nNotes.\n' },
        ],
      });
    return new Response('missing', { status: 404 });
  }) as typeof fetch;

  const updated = await createLocalSkillSources(marketplace).update(
    'https://skills.sh/acme/skills/open-knowledge-pack-plain-notes',
    [{ name: 'plain-notes', recordedSkill: 'open-knowledge-pack-plain-notes' }],
  );

  const result = updated.results.get('plain-notes');
  expect({ searches, body: result?.kind === 'skill' ? result.skill.body : result }).toEqual({
    searches: ['open-knowledge-pack-plain-notes', 'note-taking'],
    body: 'Notes.\n',
  });
});

test("an update of a skill named like an object property reports the lookup's own miss", async () => {
  const marketplace = (async (input: RequestInfo | URL) =>
    new URL(String(input)).pathname === '/api/search'
      ? Response.json({ skills: [] })
      : new Response('missing', { status: 404 })) as typeof fetch;

  const updated = createLocalSkillSources(marketplace).update(
    'https://skills.sh/acme/skills/constructor',
    [{ name: 'constructor', recordedSkill: 'constructor' }],
  );

  await expect(updated).rejects.toThrow('No skills.sh result matched acme/constructor');
});

describe('an update from a website', () => {
  function website(skills: ReadonlyMap<string, string>): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const missing = new Response('missing', { status: 404 });
      if (url.origin !== 'https://docs.example.com') return missing;
      if (url.pathname === '/.well-known/agent-skills/index.json')
        return Response.json({
          skills: [...skills.keys()].map((name) => ({ name, files: ['SKILL.md'] })),
        });
      const [, name = ''] =
        /^\/\.well-known\/agent-skills\/([^/]+)\/SKILL\.md$/.exec(url.pathname) ?? [];
      const body = skills.get(name);
      return body === undefined
        ? missing
        : new Response(`---\nname: ${name}\ndescription: D\n---\n${body}\n`);
    }) as typeof fetch;
  }

  test('reads each skill from the index under its own upstream name, and a dropped skill as gone with the names still listed', async () => {
    const site = website(
      new Map([
        ['alpha', 'Alpha, revised.'],
        ['beta', 'Beta, revised.'],
      ]),
    );

    const updated = await createLocalSkillSources(site, site).update('docs.example.com', [
      { name: 'alpha', recordedSkill: 'alpha' },
      { name: 'my-beta', recordedSkill: 'beta' },
      { name: 'gamma', recordedSkill: 'gamma' },
    ]);

    const read = (name: string) => {
      const result = updated.results.get(name);
      return result?.kind === 'skill' ? result.skill.body : result;
    };
    expect({ alpha: read('alpha'), beta: read('my-beta'), gamma: read('gamma') }).toEqual({
      alpha: 'Alpha, revised.\n',
      beta: 'Beta, revised.\n',
      gamma: { kind: 'not-found', name: 'gamma', available: ['alpha', 'beta'] },
    });
  });
});

describe('a GitHub source the marketplace does not serve', () => {
  function redirectClonesTo(repo: string, url = 'https://github.com/acme/unlisted'): void {
    for (const key of Object.keys(process.env))
      if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.${repo}.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', url);
  }

  function cloneRedirect(url?: string): void {
    const repo = join(root, 'unlisted');
    redirectClonesTo(repo, url);
    writeSkill(join(repo, 'skills', 'writer'), 'writer', 'Writes.');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    execFileSync('git', ['init', '-q', repo]);
    configureTestGitRepository(repo);
    git('add', '-A');
    git('commit', '-q', '-m', 'skills');
  }

  test('is cloned for import and discover, as the Node server does', async () => {
    cloneRedirect();
    const sources = createLocalSkillSources(offline);

    const acquired = await sources.acquire('https://github.com/acme/unlisted', ['writer']);

    expect({
      publisher: acquired.publisher,
      ref: typeof acquired.ref,
      writer: acquired.results.get('writer'),
      discovered: await sources.discover('https://github.com/acme/unlisted'),
    }).toMatchObject({
      publisher: 'acme',
      ref: 'string',
      writer: {
        kind: 'skill',
        skill: {
          name: 'writer',
          upstreamSkill: 'writer',
          subpath: 'skills/writer',
        },
      },
      discovered: [{ name: 'writer', description: 'Writes.' }],
    });
  });

  const COPY = '---\nname: access\ndescription: chat access.\n---\n\nBody of access.\n';
  const inRepository = (path: string) => join(root, 'unlisted', path);

  function gitHubAnswer(path: string): Response {
    try {
      const file = inRepository(path);
      for (let parent = join(file, '..'); parent !== root; parent = join(parent, '..'))
        if (lstatSync(parent).isSymbolicLink()) throw new Error('GitHub follows no link');
      return new Response(
        lstatSync(file).isSymbolicLink() ? readlinkSync(file) : readFileSync(file),
      );
    } catch {
      return new Response('404: Not Found', { status: 404 });
    }
  }

  function copiesAndGitHub(
    names: readonly string[],
    gitHub: (path: string) => Response = gitHubAnswer,
  ): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = String(input);
      const named = names.find((name) => url.endsWith(`/api/download/acme/unlisted/${name}`));
      if (named !== undefined)
        return Response.json({
          files: [
            { path: 'SKILL.md', contents: COPY.replaceAll('access', named) },
            { path: 'from-skills-sh.md', contents: '' },
          ],
        });
      const [, path] =
        /^https:\/\/raw\.githubusercontent\.com\/acme\/unlisted\/HEAD\/(.*)$/.exec(url) ?? [];
      return path === undefined ? new Response('missing', { status: 404 }) : gitHub(path);
    }) as typeof fetch;
  }

  function withoutGit(): void {
    vi.stubEnv('PATH', root);
    vi.mocked(gitReadExecutables).mockImplementation(function* () {
      yield* [];
      return undefined;
    });
    onTestFinished(() => {
      vi.mocked(gitReadExecutables).mockReset();
    });
  }

  const cameFrom = (files: readonly { readonly path: string }[]) =>
    files.some((file) => file.path === 'from-skills-sh.md') ? 'copy' : 'folder';

  const imported = (result: SourceSkillResult | undefined) =>
    result?.kind === 'skill' ? cameFrom(result.skill.files) : result;

  const skillAt = (path: string, manifest: string) => {
    mkdirSync(inRepository(path), { recursive: true });
    writeFileSync(join(inRepository(path), 'SKILL.md'), manifest);
  };
  const linkAt = (path: string, target: string) => {
    mkdirSync(join(inRepository(path), '..'), { recursive: true });
    symlinkSync(target, inRepository(path));
  };
  const MAIL = COPY.replace('chat', 'mail');
  const holdsMail = () => skillAt('plugins/mail/skills/access', MAIL);
  const answers = (status: number) => () => new Response('', { status });
  const lostConnection = () => {
    throw new TypeError('fetch failed');
  };

  interface FolderCase {
    readonly shows: string;
    readonly folder?: string;
    readonly layout: () => void;
    readonly gitHub?: (path: string) => Response;
    readonly cloneFails?: true;
    readonly withGit: 'copy' | 'folder';
    readonly otherwise: 'copy' | 'refused';
  }

  const FOLDER_CASES: readonly FolderCase[] = [
    {
      shows: 'the same SKILL.md in skills/<name>',
      layout: () => skillAt('plugins/mail/skills/access', COPY),
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'the same SKILL.md in <name>',
      layout: () => skillAt('plugins/mail/access', COPY),
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'the same SKILL.md in itself',
      folder: 'plugins/mail/access',
      layout: () => skillAt('plugins/mail/access', COPY),
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'another description in skills/<name>',
      layout: holdsMail,
      withGit: 'folder',
      otherwise: 'refused',
    },
    {
      shows: 'another description in <name>',
      layout: () => skillAt('plugins/mail/access', MAIL),
      withGit: 'folder',
      otherwise: 'refused',
    },
    {
      shows: 'another description in itself',
      folder: 'plugins/mail/access',
      layout: () => skillAt('plugins/mail/access', MAIL),
      withGit: 'folder',
      otherwise: 'refused',
    },
    {
      shows: 'another description in itself, under another folder name',
      layout: () => skillAt('plugins/mail', MAIL),
      withGit: 'folder',
      otherwise: 'refused',
    },
    {
      shows: 'a skill of its own and none of the name asked for',
      layout: () => skillAt('plugins/mail', MAIL.replace('name: access', 'name: mail')),
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'another name',
      layout: () =>
        skillAt('plugins/mail/skills/access', COPY.replace('name: access', 'name: door')),
      withGit: 'folder',
      otherwise: 'refused',
    },
    {
      shows: 'only another text below the same name and description',
      layout: () => skillAt('plugins/mail/skills/access', `${COPY}More.\n`),
      withGit: 'folder',
      otherwise: 'copy',
    },
    {
      shows: 'a skill of its own above the one asked for',
      layout: () => {
        skillAt('plugins/mail', MAIL.replace('name: access', 'name: mail'));
        skillAt('plugins/mail/skills/access', `${COPY}More.\n`);
      },
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'a skill of its own, and no answer for the one asked for',
      layout: () => {
        skillAt('plugins/mail', MAIL.replace('name: access', 'name: mail'));
        holdsMail();
      },
      gitHub: (path) => (path.includes('access') ? answers(503)() : gitHubAnswer(path)),
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'the skill further down only',
      layout: () => skillAt('plugins/mail/parts/access', MAIL),
      withGit: 'folder',
      otherwise: 'copy',
    },
    {
      shows: 'no skill',
      layout: () => writeSkill(inRepository('plugins/mail/scripts'), 'access', 'mail access.'),
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'nothing, being the name of the skill',
      folder: 'access',
      layout: holdsMail,
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'only a newer text, being the name of the skill',
      folder: 'access',
      layout: () => skillAt('access', `${COPY}More.\n`),
      withGit: 'folder',
      otherwise: 'copy',
    },
    {
      shows: 'a linked SKILL.md',
      layout: () => {
        skillAt('shared/access', COPY);
        linkAt('plugins/mail/skills/access/SKILL.md', '../../../../shared/access/SKILL.md');
      },
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'a linked skill folder',
      layout: () => {
        skillAt('shared/access', COPY);
        linkAt('plugins/mail/skills/access', '../../../shared/access');
      },
      withGit: 'copy',
      otherwise: 'copy',
    },
    {
      shows: 'front matter that does not parse',
      layout: () =>
        skillAt('plugins/mail/skills/access', MAIL.replace('mail access.', 'Use when: asked')),
      withGit: 'folder',
      otherwise: 'copy',
    },
    {
      shows: 'no description',
      layout: () => skillAt('plugins/mail/skills/access', '---\nname: access\n---\nMail.\n'),
      withGit: 'folder',
      otherwise: 'copy',
    },
    {
      shows: 'a list as the description',
      layout: () =>
        skillAt('plugins/mail/skills/access', MAIL.replace('mail access.', '[mail, access]')),
      withGit: 'folder',
      otherwise: 'copy',
    },
    ...[403, 429, 503].map(
      (status): FolderCase => ({
        shows: `no answer but HTTP ${status}`,
        layout: holdsMail,
        gitHub: answers(status),
        withGit: 'folder',
        otherwise: 'copy',
      }),
    ),
    {
      shows: 'no answer on a lost connection',
      layout: holdsMail,
      gitHub: lostConnection,
      withGit: 'folder',
      otherwise: 'copy',
    },
    {
      shows: 'no answer on a lost connection, which stops Git too',
      layout: holdsMail,
      gitHub: lostConnection,
      cloneFails: true,
      withGit: 'copy',
      otherwise: 'copy',
    },
  ];

  const REFUSAL =
    "skills.sh's copy of access is not the one in plugins/mail of acme/unlisted: it may be an older copy or another skill of that name. To take skills.sh's copy as it is, name acme/unlisted without the folder. A local brain on a computer with Git can import the folder's own.";

  describe.each(FOLDER_CASES)(
    'a folder that shows $shows',
    ({ folder = 'plugins/mail', layout, gitHub, cloneFails, withGit, otherwise }) => {
      const source = `acme/unlisted/${folder}`;
      const refusal = {
        problem: { status: 404, title: REFUSAL.replace('plugins/mail', folder) },
      };

      test(`gives the ${withGit} with Git`, async () => {
        layout();
        cloneRedirect('https://github.com/acme/unlisted.git');
        if (cloneFails) redirectClonesTo(join(root, 'missing'));
        const sources = createLocalSkillSources(copiesAndGitHub(['access'], gitHub));

        const acquired = await sources.acquire(source, ['access']);

        expect({
          from: imported(acquired.results.get('access')),
          commitRecorded: acquired.ref !== undefined,
        }).toEqual({ from: withGit, commitRecorded: withGit === 'folder' });
      });

      test(`is ${otherwise} without Git, and in a cloud brain`, async () => {
        layout();
        withoutGit();
        const started = join(root, 'git-started');
        writeFileSync(join(root, 'git'), `#!/bin/sh\necho > '${started}'\n`, { mode: 0o755 });
        const fetchImpl = copiesAndGitHub(['access'], gitHub);

        const local = await createLocalSkillSources(fetchImpl)
          .acquire(source, ['access'])
          .then(({ results }) => imported(results.get('access')), skillSourceProblem);
        const cloud = await acquireStudioSkill(
          publicSkillFetchTransports(fetchImpl),
          source,
          'access',
        ).then(
          ({ files }) => cameFrom(files),
          (error: unknown) => error,
        );

        for (const outcome of [local, cloud])
          if (otherwise === 'copy') expect.soft(outcome).toBe('copy');
          else expect.soft(outcome).toMatchObject(refusal);
        expect(existsSync(started)).toBe(false);
      });
    },
  );

  test('a skill named right after the repository does not wait for Git where no folder has its name', async () => {
    holdsMail();
    const git = join(root, 'git');
    const started = join(root, 'git-started');
    writeFileSync(git, `#!/bin/sh\necho > '${started}'\nexit 1\n`, { mode: 0o755 });
    vi.mocked(gitReadExecutables).mockImplementation(function* () {
      yield git;
      return undefined;
    });
    onTestFinished(() => {
      vi.mocked(gitReadExecutables).mockReset();
    });
    const sources = createLocalSkillSources(copiesAndGitHub(['access']));

    const { results } = await sources.acquire('acme/unlisted/access', ['access']);

    expect({
      from: imported(results.get('access')),
      gitStarted: existsSync(started),
    }).toEqual({ from: 'copy', gitStarted: false });
  });

  test('two skills from one folder each come from the folder, or from skills.sh where the folder only links to one', async () => {
    holdsMail();
    skillAt('shared/notes', COPY);
    linkAt('plugins/mail/skills/notes/SKILL.md', '../../../../shared/notes/SKILL.md');
    cloneRedirect('https://github.com/acme/unlisted.git');
    const sources = createLocalSkillSources(copiesAndGitHub(['access', 'notes']));

    const acquired = await sources.acquire('acme/unlisted/plugins/mail', ['access', 'notes']);

    expect({
      access: imported(acquired.results.get('access')),
      notes: imported(acquired.results.get('notes')),
    }).toEqual({ access: 'folder', notes: 'copy' });
  });

  test('updates each skill from the folder it was imported from, or from skills.sh where that folder is gone', async () => {
    holdsMail();
    skillAt('plugins/chat/skills/access', COPY);
    cloneRedirect('https://github.com/acme/unlisted.git');
    const sources = createLocalSkillSources(copiesAndGitHub(['access', 'notes']));

    const { results } = await sources.update('acme/unlisted', [
      { name: 'mail', recordedSkill: 'access', recordedFolder: 'plugins/mail/skills/access' },
      { name: 'chat', recordedSkill: 'access', recordedFolder: 'plugins/chat/skills/access' },
      { name: 'my-notes', recordedSkill: 'notes', recordedFolder: 'plugins/mail/skills/notes' },
    ]);

    for (const product of ['mail', 'chat'])
      expect.soft(results.get(product), product).toMatchObject({
        kind: 'skill',
        skill: { description: `${product} access.` },
      });
    expect(imported(results.get('my-notes'))).toBe('copy');
  });

  test('an update whose folder shows a newer text fails when Git cannot fetch it', async () => {
    skillAt('plugins/chat/skills/access', `${COPY}More.\n`);
    redirectClonesTo(join(root, 'missing'));
    const sources = createLocalSkillSources(copiesAndGitHub(['access']));

    const updated = sources.update('acme/unlisted', [
      { name: 'access', recordedFolder: 'plugins/chat/skills/access' },
    ]);

    await expect(updated).rejects.toThrow('git clone failed');
  });

  const down = (async () => new Response('down', { status: 503 })) as typeof fetch;

  const failedFetches = [
    ['import', (sources: LocalSkillSources) => sources.acquire('acme/unlisted', ['writer'])],
    [
      'update',
      (sources: LocalSkillSources) => sources.update('acme/unlisted', [{ name: 'writer' }]),
    ],
    ['discover', (sources: LocalSkillSources) => sources.discover('acme/unlisted')],
  ] as const;

  test.each(failedFetches)(
    'that cannot be cloned either while the marketplace is down is an outage to retry for %s',
    async (_use, read) => {
      const missing = join(root, 'missing');
      redirectClonesTo(missing);

      const refused = await read(createLocalSkillSources(down)).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(SkillRegistryUnreachableError);
      expect(refused).toMatchObject({
        message: expect.stringMatching(/HTTP 503.*directly also failed/),
        cause: { message: expect.stringContaining(missing) },
      });
      expect(refused).not.toMatchObject({ message: expect.stringContaining(missing) });
    },
  );

  test.each(failedFetches)(
    'that needs Git while the marketplace is down says so for %s on a computer without Git',
    async (_use, read) => {
      withoutGit();

      const refused = await read(createLocalSkillSources(down)).catch((error: unknown) => error);

      expect(refused).not.toBeInstanceOf(SkillRegistryUnreachableError);
      expect(refused).toMatchObject({
        message:
          "Fetching https://github.com/acme/unlisted.git needs Git, which wasn't found on this computer. Install Git, then try again.",
      });
    },
  );

  test.each([
    ['outside the repository', '../../outside', 'subpath escapes the clone'],
    ['the repository lacks', 'skills/absent', 'subpath not found in repo'],
  ])(
    'that was cloned keeps the refusal of a folder %s while the marketplace is down',
    async (_folder, subpath, refusal) => {
      cloneRedirect('https://github.com/acme/unlisted.git');

      const refused = await createLocalSkillSources(down)
        .acquire(`acme/unlisted/${subpath}`, ['writer'])
        .catch((error: unknown) => error);

      expect(refused).not.toBeInstanceOf(SkillRegistryUnreachableError);
      expect(refused).toMatchObject({ message: expect.stringContaining(refusal) });
    },
  );

  test.each(failedFetches)(
    'that cannot be cloned while the marketplace answers is not an outage for %s',
    async (_use, read) => {
      redirectClonesTo(join(root, 'missing'));

      const refused = await read(createLocalSkillSources(offline)).catch((error: unknown) => error);

      expect(refused).not.toBeInstanceOf(SkillRegistryUnreachableError);
      expect(refused).toMatchObject({ message: expect.stringContaining('git clone failed') });
    },
  );
});

describe('an update from a git source picks the skill folder as the Node server does', () => {
  function gitSources(layouts: Readonly<Record<string, (repo: string) => void>>): void {
    for (const key of Object.keys(process.env))
      if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const repos = Object.entries(layouts);
    for (const [index, [name, layout]] of repos.entries()) {
      const repo = join(root, 'repos', name);
      mkdirSync(repo, { recursive: true });
      layout(repo);
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
      execFileSync('git', ['init', '-q', repo]);
      configureTestGitRepository(repo);
      git('add', '-A');
      git('commit', '-q', '-m', 'skills');
      vi.stubEnv(`GIT_CONFIG_KEY_${index}`, `url.${repo}.insteadOf`);
      vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, `https://github.com/acme/${name}`);
    }
    vi.stubEnv('GIT_CONFIG_COUNT', String(repos.length));
  }

  async function writerFrom(repo: string, recorded?: string | null) {
    const sources = createLocalSkillSources(offline);
    const source = `https://github.com/acme/${repo}`;
    const acquired =
      recorded === null
        ? await sources.acquire(source, ['writer'])
        : await sources.update(source, [
            { name: 'writer', ...(recorded === undefined ? {} : { recordedFolder: recorded }) },
          ]);
    const result = acquired.results.get('writer');
    return result?.kind === 'skill'
      ? {
          from: result.skill.description,
          subpath: result.skill.subpath,
          folder: result.skill.folder,
        }
      : result;
  }

  test('keeps a recorded folder that still holds the skill, records a lone match elsewhere, and otherwise clears the record or leaves it', async () => {
    gitSources({
      kept: (repo) => {
        writeSkill(join(repo, 'a', 'writer'), 'writer', 'First.');
        writeSkill(join(repo, 'z', 'writer'), 'writer', 'Recorded.');
      },
      moved: (repo) => writeSkill(join(repo, 'tools', 'writer'), 'writer', 'Moved.'),
      top: (repo) => writeSkill(repo, 'writer', 'Root.'),
      twice: (repo) => {
        writeSkill(join(repo, 'a', 'writer'), 'writer', 'First.');
        writeSkill(join(repo, 'b', 'writer'), 'writer', 'Second.');
      },
    });

    expect({
      kept: await writerFrom('kept', 'z/writer'),
      imported: await writerFrom('kept', null),
      moved: await writerFrom('moved', 'skills/writer'),
      atRoot: await writerFrom('top', 'skills/writer'),
      twiceRecorded: await writerFrom('twice', 'skills/writer'),
      twiceUnrecorded: await writerFrom('twice'),
    }).toEqual({
      kept: { from: 'Recorded.', subpath: 'z/writer', folder: undefined },
      imported: { from: 'First.', subpath: 'a/writer', folder: undefined },
      moved: {
        from: 'Moved.',
        subpath: 'tools/writer',
        folder: { kind: 'set', subpath: 'tools/writer' },
      },
      atRoot: { from: 'Root.', subpath: undefined, folder: { kind: 'clear' } },
      twiceRecorded: { from: 'First.', subpath: 'a/writer', folder: { kind: 'clear' } },
      twiceUnrecorded: { from: 'First.', subpath: 'a/writer', folder: undefined },
    });
  });

  test('finds the skill by its local name, by a frontmatter name equal to it, or as the only skill of its source', async () => {
    gitSources({
      top: (repo) => writeSkill(repo, 'writer', 'Root.'),
      renamed: (repo) => writeSkill(join(repo, 'skills', 'scribe'), 'scribe', 'Renamed.'),
      local: (repo) => {
        writeSkill(join(repo, 'skills', 'writer'), 'writer', 'Local name.');
        writeSkill(join(repo, 'skills', 'reader'), 'reader', 'Other.');
      },
    });
    const sources = createLocalSkillSources(offline);
    const updated = async (repo: string, recordedSkill: string, recordedFolder?: string) => {
      const acquired = await sources.update(`https://github.com/acme/${repo}`, [
        {
          name: 'writer',
          recordedSkill,
          ...(recordedFolder === undefined ? {} : { recordedFolder }),
        },
      ]);
      const result = acquired.results.get('writer');
      return result?.kind === 'skill'
        ? { from: result.skill.description, folder: result.skill.folder }
        : result;
    };

    expect({
      rootUnderCloneName: await updated('top', 'ok-skill-import-a1b2c3'),
      renamedAlone: await updated('renamed', 'writer', 'skills/writer'),
      localName: await updated('local', 'writer-upstream'),
    }).toEqual({
      rootUnderCloneName: { from: 'Root.', folder: undefined },
      renamedAlone: {
        from: 'Renamed.',
        folder: { kind: 'set', subpath: 'skills/scribe' },
      },
      localName: {
        from: 'Local name.',
        folder: { kind: 'set', subpath: 'skills/writer' },
      },
    });
  });

  test('a refused name at the root of a git source lists the skill by its own name', async () => {
    gitSources({ top: (repo) => writeSkill(repo, 'writer', 'Root.') });

    const acquired = await createLocalSkillSources(offline).acquire('https://github.com/acme/top', [
      'reader',
    ]);

    expect(acquired.results.get('reader')).toMatchObject({
      kind: 'not-found',
      available: ['writer'],
    });
  });

  test('never reads a recorded folder that leads out of the source', async () => {
    gitSources({
      inside: (repo) => writeSkill(join(repo, 'skills', 'writer'), 'writer', 'Inside.'),
    });
    const planted = join(root, 'planted');
    writeSkill(planted, 'writer', 'Outside.');

    const acquired = await createLocalSkillSources(offline).update(
      'https://github.com/acme/inside',
      [{ name: 'writer', recordedFolder: `${'../'.repeat(40)}${planted.slice(1)}` }],
    );
    const result = acquired.results.get('writer');

    expect(result?.kind === 'skill' ? result.skill.description : result).toBe('Inside.');
  });
});

describe('an update from a source that cannot give the skill', () => {
  const problemOf = (result: SourceSkillResult | undefined) =>
    result?.kind === 'failed' && result.error instanceof BrainOperationError
      ? result.error.problem
      : result;

  test('reads a source with no skill as one that no longer has it, where an import refuses the source', async () => {
    const sources = createLocalSkillSources(offline);

    const update = await sources.update(root, [{ name: 'writer' }]);
    const imported = await sources.acquire(root, ['writer']).catch((error: unknown) => error);

    expect({
      update: update.results.get('writer'),
      imported: imported instanceof BrainOperationError ? imported.problem : imported,
    }).toMatchObject({
      update: { kind: 'not-found', available: [] },
      imported: { status: 404, title: 'No SKILL.md found in source.' },
    });
  });

  test('refuses a SKILL.md it cannot read as the Node update does, where an import calls it unreadable', async () => {
    writeSkill(join(root, 'writer'), 'writer', 'Writes.');
    const sources = createLocalSkillSources(offline);

    vi.mocked(parseSkillDir).mockReturnValueOnce(null);
    const update = await sources.update(root, [{ name: 'writer' }]);
    vi.mocked(parseSkillDir).mockReturnValueOnce(null);
    const imported = await sources.acquire(root, ['writer']);

    expect({
      update: problemOf(update.results.get('writer')),
      imported: problemOf(imported.results.get('writer')),
    }).toMatchObject({
      update: { status: 422, title: 'Source has no readable skill.' },
      imported: { status: 404, title: 'SKILL.md unreadable in source.' },
    });
  });
});
