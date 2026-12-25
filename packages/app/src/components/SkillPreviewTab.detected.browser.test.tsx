import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { emitSkillsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { setServerSkillMoves } from '@/lib/server-skill-moves';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/SkillMarkdownViewer', () => ({
  SkillMarkdownViewer: ({ fileName, text }: { fileName: string; text: string }) => (
    <article data-testid="skill-md-viewer" data-file={fileName}>
      {text}
    </article>
  ),
}));
vi.mock('@/hooks/use-skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-skills')>()),
  useSkills: () => ({ status: 'ready', data: [] }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTabs: [], closeTab() {}, closeTabs() {}, openTarget() {} }),
}));

const { SkillPreviewTab } = await import('./SkillPreviewTab');

const ETAG = `"sha256-${'0'.repeat(64)}"`;
const PLUGIN_SKILL = '/home/.claude/plugins/cache/team/eng/1.0.0/skills/review';
const BRAIN_PLUGIN_SKILL = '/work/notes/.claude/plugins/eng/skills/review';
const FILES: Record<string, string> = {
  'SKILL.md': '---\nname: review\ndescription: Reviews code\n---\nRead the diff first.\n',
  'references/guide.md': 'Check the tests.\n',
};
const detected = {
  name: 'review',
  description: 'Reviews code',
  path: PLUGIN_SKILL,
  hosts: ['claude'],
  filePaths: ['SKILL.md', 'references/guide.md'],
  plugin: { name: 'eng', marketplace: 'team', provider: 'claude', url: null },
  outsideBrain: true,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setServerSkillMoves(false);
  setBrainRuntime(false);
});

function fileRead(request: Request, reads: string[]) {
  const query = new URL(request.url).searchParams;
  const path = query.get('path') ?? '';
  reads.push(`${query.get('skillPath')} ${path}`);
  return { path, text: FILES[path] ?? null, etag: ETAG };
}

function preview(props: {
  source: string;
  name: string;
  level: 'global' | 'project';
  path?: string;
  subtitle?: string;
}) {
  render(<SkillPreviewTab flavor="detected" subtitle="claude" {...props} />);
}

const viewerText = () => screen.queryByTestId('skill-md-viewer')?.textContent ?? '';

test("a detected Global skill's preview shows each file's text from the detected file read", async () => {
  const endpoint = serveDeviceSkills();
  const reads: string[] = [];
  endpoint.answerLocal('device.detectedSkills.list', () => ({
    items: [detected],
    nextCursor: null,
  }));
  endpoint.answerLocal('device.detectedSkills.files.get', (request) => fileRead(request, reads));

  preview({ source: PLUGIN_SKILL, name: 'review', level: 'global', path: 'references/guide.md' });

  await waitFor(() => expect(viewerText()).toBe(FILES['references/guide.md']));
  expect(reads.toSorted()).toEqual([
    `${PLUGIN_SKILL} SKILL.md`,
    `${PLUGIN_SKILL} references/guide.md`,
  ]);
  await waitFor(() => expect(document.body.textContent).toContain('is part of the eng plugin'));
});

test("a detected brain skill's preview shows its text from the brain's detected file read", async () => {
  setBrainRuntime(true);
  setServerSkillMoves(true);
  serveDeviceSkills();
  const reads: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const request =
        input instanceof Request ? input : new Request(new URL(String(input), location.href));
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/local/detected-skills')
        return Response.json({
          items: [{ ...detected, path: BRAIN_PLUGIN_SKILL }],
          nextCursor: null,
        });
      if (pathname === '/v1/local/detected-skills/files')
        return Response.json(fileRead(request, reads));
      return Response.json({ message: 'Not in this fixture' }, { status: 404 });
    }),
  );

  preview({ source: BRAIN_PLUGIN_SKILL, name: 'review', level: 'project' });

  await waitFor(() => expect(viewerText()).toBe(FILES['SKILL.md']));
  expect(reads.toSorted()).toEqual([
    `${BRAIN_PLUGIN_SKILL} SKILL.md`,
    `${BRAIN_PLUGIN_SKILL} references/guide.md`,
  ]);
});

test('the other copy of a forked Global skill opens with its own text, read by the path of the fork', async () => {
  const fork = '.codex/skills/shared/SKILL.md';
  const endpoint = serveDeviceSkills([
    deviceSkill('shared', {
      forks: [{ host: 'codex', path: fork, description: 'The Codex copy' }],
    }),
  ]);
  const reads: string[] = [];
  endpoint.answerLocal('device.detectedSkills.files.get', (request) => {
    const read = fileRead(request, reads);
    return { ...read, text: 'The Codex copy says this.\n' };
  });

  preview({ source: fork, name: 'shared', level: 'global' });

  await waitFor(() => expect(viewerText()).toBe('The Codex copy says this.\n'));
  expect(reads).toEqual([`${fork} SKILL.md`]);
  expect(screen.getByText('The Codex copy')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Edit|Rename|Delete|Duplicate|Add/ })).toBeNull();
});

test('the preview of another copy shows what is on disk when it is opened again, when the window is returned to, and after skills change, and says when it is gone', async () => {
  const fork = '.codex/skills/followed/SKILL.md';
  const endpoint = serveDeviceSkills([
    deviceSkill('followed', { forks: [{ host: 'codex', path: fork, description: null }] }),
  ]);
  let onDisk = 'First text.\n';
  endpoint.answerLocal('device.detectedSkills.files.get', () => ({
    path: 'SKILL.md',
    text: onDisk,
    etag: ETAG,
  }));
  const open = () => preview({ source: fork, name: 'followed', level: 'global' });
  open();
  await waitFor(() => expect(viewerText()).toBe('First text.\n'));

  onDisk = 'Changed while closed.\n';
  cleanup();
  open();
  expect(viewerText()).toBe('First text.\n');
  await waitFor(() => expect(viewerText()).toBe('Changed while closed.\n'));

  onDisk = 'Changed in another window.\n';
  act(() => window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(viewerText()).toBe('Changed in another window.\n'));

  onDisk = 'Changed by the app.\n';
  act(() => emitSkillsChanged());
  await waitFor(() => expect(viewerText()).toBe('Changed by the app.\n'));

  endpoint.answerLocal('device.skills.list', () => ({
    items: [deviceSkill('followed')],
    nextCursor: null,
    etag: null,
    hostAliases: {},
  }));
  act(() => window.dispatchEvent(new Event('focus')));
  const gone = "Couldn't load this skill: This skill is no longer detected.";
  expect(await screen.findByRole('alert')).toHaveTextContent(gone);
  expect(viewerText()).toBe('');
  cleanup();
  open();
  expect(viewerText()).toBe('');
  expect(await screen.findByRole('alert')).toHaveTextContent(gone);
});

test('a skill that is no longer detected shows no text', async () => {
  const endpoint = serveDeviceSkills();
  const reads: string[] = [];
  endpoint.answerLocal('device.detectedSkills.files.get', (request) => fileRead(request, reads));

  preview({ source: '/home/.ssh', name: 'id_rsa', level: 'global' });

  await waitFor(() =>
    expect(endpoint.requests.map(({ url }) => url.pathname)).toContain('/v1/local/device/skills'),
  );
  expect(viewerText()).toBe('');
  expect(reads).toEqual([]);
});

test('a link that names a tool by a word every object knows shows the preview with that word', async () => {
  serveDeviceSkills();

  preview({ source: '.x/skills/y', name: 'y', level: 'global', subtitle: '__proto__' });

  await waitFor(() =>
    expect(document.body.textContent).toContain('detected in __proto__ at the Global level.'),
  );
});
