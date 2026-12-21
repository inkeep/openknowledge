import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { skillsCommand } from './skills.ts';

const server = vi.hoisted(() => ({ running: false, port: 4100 }));

vi.mock('./lock-state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lock-state.ts')>();
  return {
    ...actual,
    inspectLock: (...args: Parameters<typeof actual.inspectLock>) =>
      server.running
        ? { status: 'alive', lockPath: 'server.lock', lock: { pid: 4242, port: server.port } }
        : actual.inspectLock(...args),
  };
});

let brainDir: string;

beforeEach(() => {
  brainDir = mkdtempSync(join(tmpdir(), 'ok-skills-import-'));
  vi.spyOn(process, 'cwd').mockReturnValue(brainDir);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  server.running = false;
  server.port = 4100;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  rmSync(brainDir, { recursive: true, force: true });
});

test('skills installed escapes skill and pack metadata only in human output', async () => {
  const home = join(brainDir, 'home');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const name = 'day\u001b]0;notes\u0007\rlog';
  const version = '1\u001b[32m.2';
  const skill = join(brainDir, '.claude', 'skills', 'example');
  const plugin = join(brainDir, 'plugins', 'travel');
  const bundled = join(plugin, 'skills', 'trip-log');
  mkdirSync(skill, { recursive: true });
  mkdirSync(bundled, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\n---\nExample\n`);
  writeFileSync(join(bundled, 'SKILL.md'), '---\nname: trip-log\n---\nExample\n');
  writeFileSync(
    join(plugin, 'plugin.json'),
    JSON.stringify({ $schema: 'https://agent-plugins.org/schema.json', name: 'travel', version }),
  );
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await skillsCommand().parseAsync(['installed', '--json'], { from: 'user' });
  expect(JSON.parse(stdout.mock.calls.flat().join(''))).toMatchObject({
    skills: [{ name }, { name: 'trip-log', provenance: { version } }],
    packs: [{ name }, { name: 'travel', version }],
  });

  stdout.mockClear();
  await skillsCommand().parseAsync(['installed'], { from: 'user' });
  const raw = stdout.mock.calls.flat().join('');
  expect(raw).not.toContain('\u001b]0;');
  expect(raw).not.toContain('1\u001b[32m');
  expect(raw).not.toContain('\r');
  const text = stripVTControlCharacters(raw);
  expect(text).toContain('day\\u001b]0;notes\\u0007\\u000dlog  claude');
  expect(text).toContain('trip-log v1\\u001b[32m.2  agent-plugins');
  expect(text).toContain('day\\u001b]0;notes\\u0007\\u000dlog v0.0.0');
  expect(text).toContain('travel v1\\u001b[32m.2');
});

describe('skills import without a running server', () => {
  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
  ])('%s: names %s start as the remedy', async (channel, command) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([text]) => String(text))
      .join('');
    expect(stderr).toContain('no running OpenKnowledge server for this brain. Start it with');
    expect(stderr).toContain(`${command} start`);
    expect(stderr).toContain(' and retry.\n');
    expect(process.exitCode).toBe(1);
  });
});

describe('skills import', () => {
  function enterControlCharacterBrain() {
    const brain = join(brainDir, 'notes\u001b]0;title\u0007\rbrain');
    mkdirSync(brain);
    vi.mocked(process.cwd).mockReturnValue(brain);
    vi.stubEnv('HOME', brain);
    return { brain, shown: join(brainDir, 'notes\\u001b]0;title\\u0007\\u000dbrain') };
  }

  function expectNoRawBrainName(stderr: string) {
    expect(stderr).not.toContain('\u001b]0;');
    expect(stderr).not.toContain('\u0007');
    expect(stderr).not.toContain('\r');
  }

  test.runIf(process.getuid !== undefined)(
    'requires a safe lock removal and a running server before retrying import',
    async () => {
      const { brain, shown } = enterControlCharacterBrain();
      const lockDir = join(brain, '.openknowledge', 'local');
      mkdirSync(lockDir, { recursive: true });
      symlinkSync('other.lock', join(lockDir, 'server.lock'));
      const lockPath = join(shown, '.openknowledge', 'local', 'server.lock');

      await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });

      const stderr = vi.mocked(process.stderr.write).mock.calls.flat().join('');
      expect(stderr).toContain('Cannot import the skill');
      expect(stderr).toContain(lockPath);
      expect(stderr).toContain('symbolic link or belongs to another account');
      expect(stderr).toContain('stop it from that account');
      expect(stderr).toContain(
        `Once no OpenKnowledge server is using this folder, remove the lock file at ${lockPath} and start the server before retrying the import.`,
      );
      expect(stderr).not.toContain('Start it with');
      expectNoRawBrainName(stderr);
      expect(process.exitCode).toBe(1);
    },
  );

  test.runIf(process.getuid !== undefined)(
    'names a file blocking the lock folder and how to clear it',
    async () => {
      const { brain, shown } = enterControlCharacterBrain();
      writeFileSync(join(brain, '.openknowledge'), 'user file');
      const blocked = join(shown, '.openknowledge');

      await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });

      const stderr = vi.mocked(process.stderr.write).mock.calls.flat().join('');
      expect(stderr).toContain(
        `Cannot import the skill because Expected a folder at ${blocked}. Confirm no OpenKnowledge server is using this folder, move the file or link at ${blocked} aside, leaving any link target where it is, create a regular folder at that path, and retry.\n`,
      );
      expect(stderr).not.toContain('Start it with');
      expectNoRawBrainName(stderr);
      expect(process.exitCode).toBe(1);
    },
  );

  function importing(
    outcome = 'unchanged',
    metadata: Partial<
      Pick<PublicApiOutputs['brains']['skills']['import'], 'name' | 'origin' | 'warnings'>
    > = {},
  ) {
    server.running = true;
    vi.stubEnv('OK_AGENT_NAME', 'test-agent');
    vi.stubEnv('OK_CONNECTION_ID', 'test-connection');
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
      return Response.json({
        name: 'trip-log',
        outcome,
        path: '.agents/skills/trip-log/SKILL.md',
        description: null,
        hosts: [],
        symlinkedHosts: [],
        forks: [],
        filePaths: [],
        size: null,
        unservableReason: null,
        managed: false,
        origin: null,
        modified: false,
        revertable: false,
        plugin: null,
        ...metadata,
      });
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return sent;
  }

  test('escapes the imported name, source and warning detail for display', async () => {
    importing('created', {
      name: 'trip\u001b[32m-log',
      origin: {
        source: 'local\rskills',
        publisher: null,
        skill: null,
        marketplaceUrl: null,
        importedAt: '2026-01-01T00:00:00Z',
        autoUpdate: null,
      },
      warnings: [
        { code: 'skill_no_description', detail: 'Missing\u001b]0;note\u0007 description' },
      ],
    });
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    const raw = vi.mocked(process.stdout.write).mock.calls.flat().join('');
    expect(raw).not.toContain('trip\u001b[32m');
    expect(raw).not.toContain('\r');
    expect(raw).not.toContain('\u001b]0;');
    const text = stripVTControlCharacters(raw);
    expect(text).toContain('Imported trip\\u001b[32m-log from local\\u000dskills.');
    expect(text).toContain('! Missing\\u001b]0;note\\u0007 description');
  });

  test('a future outcome confirms import once without claiming a specific change', async () => {
    const sent = importing('attached');
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toHaveLength(1);
    const output = vi.mocked(process.stdout.write).mock.calls.flat().join('');
    expect(output).toContain('Imported');
    expect(stripVTControlCharacters(output)).toContain('Imported trip-log from owner/repo.');
    expect(output).not.toContain('Saved as');
  });

  test('an import goes to the brain skills import route of the running server', async () => {
    const sent = importing();
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toEqual([
      { path: '/v1/brains/local/skills/import', body: { source: 'owner/repo' } },
    ]);
  });
});

describe('skills import identity', () => {
  function importing() {
    server.running = true;
    const sent: Headers[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers));
      return Response.json({ name: 'trip-log', outcome: 'unchanged' });
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return sent;
  }

  test('sends the connection type and the agent session it runs in', async () => {
    vi.stubEnv('OPENKNOWLEDGE_HOSTED_AGENT', undefined);
    vi.stubEnv('OK_AGENT_NAME', 'trip-planner');
    vi.stubEnv('OK_CONNECTION_ID', 'session-7');
    const sent = importing();
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.get('openknowledge-connection-type')).toBe('cli');
    expect(sent[0]?.get('openknowledge-session-name')).toBe('trip-planner');
    expect(sent[0]?.get('openknowledge-session-id')).toBe('session-7');
  });

  test('an agent name a header cannot carry is refused and nothing is imported', async () => {
    vi.stubEnv('OK_AGENT_NAME', 'trip\u0001planner');
    const sent = importing();
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe('skills import against a lock port that redirects', () => {
  async function listening(handle: (path: string, res: ServerResponse) => void): Promise<number> {
    const listener = createServer((req, res) => {
      req.resume();
      handle(req.url ?? '', res);
    });
    await new Promise<void>((resolveListen) => listener.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          listener.closeAllConnections();
          listener.close(() => resolveClose());
        }),
    );
    return (listener.address() as AddressInfo).port;
  }

  test('the import is refused on the redirect and nothing is sent off the lock port', async () => {
    const reachedOffPort: string[] = [];
    const offPort = await listening((path, res) => {
      reachedOffPort.push(path);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"planted"}');
    });
    server.port = await listening((path, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${offPort}${path}` }).end();
    });
    server.running = true;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });

    expect(reachedOffPort).toEqual([]);
    const stderr = stripVTControlCharacters(
      vi
        .mocked(process.stderr.write)
        .mock.calls.map(([text]) => String(text))
        .join(''),
    );
    expect(stderr).toContain('Import result unknown: The answer did not come from the public API.');
    expect(process.exitCode).toBe(1);
  });

  test('a 2xx answer that is not an import result fails and names no imported skill', async () => {
    vi.stubEnv('OK_AGENT_NAME', 'test-agent');
    vi.stubEnv('OK_CONNECTION_ID', 'test-connection');
    server.port = await listening((_path, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('truncated');
    });
    server.running = true;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });

    const stdout = vi
      .mocked(process.stdout.write)
      .mock.calls.map(([text]) => String(text))
      .join('');
    expect({ stdout, exitCode: process.exitCode }).toEqual({ stdout: '', exitCode: 1 });
  });
});

describe('skills import replies that do not confirm an import', () => {
  function answering(reply: unknown) {
    server.running = true;
    vi.stubEnv('OK_AGENT_NAME', 'test-agent');
    vi.stubEnv('OK_CONNECTION_ID', 'test-connection');
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      sent.push(new URL(url).pathname);
      return Response.json(reply);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return sent;
  }

  function output() {
    const read = (stream: NodeJS.WriteStream) =>
      stripVTControlCharacters(
        vi
          .mocked(stream.write)
          .mock.calls.map(([text]) => String(text))
          .join(''),
      );
    return { stdout: read(process.stdout), stderr: read(process.stderr) };
  }

  test('a JSON 200 that is not an import result says the import may have been saved', async () => {
    const sent = answering({ skill: {} });
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(sent).toHaveLength(1);
    expect({ ...output(), exitCode: process.exitCode }).toEqual({
      stdout: '',
      stderr: expect.stringContaining('The skill may already have been saved.'),
      exitCode: 1,
    });
  });

  test('a 503 under a code this build does not know says the import may have been saved', async () => {
    answering({});
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.\rDetails' },
        { status: 503 },
      ),
    );
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    expect(output().stderr).toContain('Try again later.\\u000dDetails');
    expect({ ...output(), exitCode: process.exitCode }).toEqual({
      stdout: '',
      stderr: expect.stringContaining('The skill may already have been saved.'),
      exitCode: 1,
    });
  });

  test('a refused fetch prints each line of its detail on its own line, later lines marked as part of it, with controls escaped', async () => {
    answering({});
    const detail =
      "git clone failed for https://example.test/repo.git: error: invalid path 'a\rb'\nfatal: unable to checkout working tree\u001b[2J";
    vi.stubGlobal('fetch', async () =>
      Response.json(
        {
          defined: true,
          code: 'BAD_REQUEST',
          message: `Could not fetch source. ${detail}`,
          data: {
            reason: 'invalid_request',
            type: 'urn:openknowledge:error:invalid-request',
            detail,
          },
        },
        { status: 400 },
      ),
    );
    await skillsCommand().parseAsync(['import', 'owner/repo'], { from: 'user' });
    const raw = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([text]) => String(text))
      .join('');
    expect(raw).not.toContain('\r');
    expect(raw).not.toContain('\u001b[2J');
    expect(stripVTControlCharacters(raw).split('\n')).toEqual([
      "Import failed: git clone failed for https://example.test/repo.git: error: invalid path 'a\\u000db'",
      '  | fatal: unable to checkout working tree\\u001b[2J',
      '',
    ]);
    expect(process.exitCode).toBe(1);
  });

  test('a --skill value the import contract refuses names the argument and sends nothing', async () => {
    const sent = answering({});
    await skillsCommand().parseAsync(['import', 'owner/repo', '--skill', 'x'.repeat(201)], {
      from: 'user',
    });
    expect(sent).toEqual([]);
    expect(output().stderr).toMatch(/Import failed: skill: /);
    expect(process.exitCode).toBe(1);
  });
});
