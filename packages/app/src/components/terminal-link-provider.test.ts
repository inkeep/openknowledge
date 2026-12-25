import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ILink } from '@xterm/xterm';
import { expect, onTestFinished, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import type { CheckTargetExistsResult } from '@/lib/desktop-bridge-types';
import {
  createTerminalFileLinkProvider,
  type TerminalFileLinkProviderDeps,
} from './terminal-link-provider';
import type { TerminalLinkTarget } from './terminal-links';

type Exists = TerminalFileLinkProviderDeps['checkTargetExists'];

function linesShowing(line: string, deps: Partial<TerminalFileLinkProviderDeps> = {}) {
  const opened: TerminalLinkTarget[] = [];
  const checkTargetExists = vi.fn<Exists>(deps.checkTargetExists ?? (async () => 'exists'));
  const provider = createTerminalFileLinkProvider({
    brainPath: () => '/Users/me/project',
    readLogicalLine: (startLine) => ({ text: line, startLine, cols: 80 }),
    getSnapshot: () => null,
    onActivate: (target) => opened.push(target),
    ...deps,
    checkTargetExists,
  });
  const hover = () =>
    new Promise<ILink[] | undefined>((resolve) => provider.provideLinks(3, resolve));
  return { hover, opened, checkTargetExists };
}

test('a path that exists is a link at its place on the line, and is checked once however often it is hovered', async () => {
  const { hover, checkTargetExists } = linesShowing('see src/foo.ts here');
  expect(await hover()).toEqual([
    expect.objectContaining({
      text: 'src/foo.ts',
      range: { start: { x: 5, y: 3 }, end: { x: 14, y: 3 } },
    }),
  ]);
  await hover();
  expect(checkTargetExists.mock.calls).toEqual([['doc', 'src/foo.ts']]);
});

test('a path that is not there yet becomes a link once it is', async () => {
  let answer: CheckTargetExistsResult = 'missing';
  const { hover, checkTargetExists } = linesShowing('writing notes/plan.md', {
    checkTargetExists: async () => answer,
  });
  expect(await hover()).toBeUndefined();
  expect(checkTargetExists).toHaveBeenCalledOnce();
  answer = 'exists';
  expect(await hover()).toHaveLength(1);
});

test('a path with no extension that is no page is looked for as a folder', async () => {
  const { hover, opened, checkTargetExists } = linesShowing('cd packages/app now', {
    checkTargetExists: async (kind) => (kind === 'folder' ? 'exists' : 'missing'),
  });
  const [link] = (await hover()) ?? [];
  link?.activate({} as MouseEvent, link.text);
  expect(opened).toEqual([{ kind: 'folder', relPath: 'packages/app' }]);
  expect(checkTargetExists.mock.calls.map(([kind]) => kind)).toEqual(['doc', 'folder']);
});

test.for([
  { line: 'built /tmp/out/report.pdf', links: 1 },
  { line: 'open guides/setup.md', links: 1 },
  { line: 'cat ../../etc/passwd.md', links: undefined },
])('"$line" is settled without asking the desktop: $links', async ({ line, links }) => {
  const { hover, checkTargetExists } = linesShowing(line, {
    getSnapshot: () => ({
      pages: new Set(['guides/setup']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Set([storedDocumentPath('guides/setup.md')]), true),
    }),
  });
  expect((await hover())?.length).toBe(links);
  expect(checkTargetExists).not.toHaveBeenCalled();
});

test('a desktop that cannot be asked leaves the path as text', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { hover } = linesShowing('x src/a.ts', {
    checkTargetExists: async () => Promise.reject(new Error('ipc down')),
  });
  expect(await hover()).toBeUndefined();
});
