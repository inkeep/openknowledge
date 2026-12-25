import {
  CloudBrainIdSchema,
  CloudServerSchema,
  DeviceBrainIdSchema,
  loneFileDigest,
} from '@inkeep/openknowledge-core/names';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import type { Brain } from './brain-paths';
import { enterBrain, enterLoneFile, switchBrainScope } from './brain-scope';
import { useBrain } from './use-brain';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function showLocalBrain(folder: string | null): void {
  enterListedBrain({
    brain: { host: 'device', brainId: DeviceBrainIdSchema.parse(BRAIN_ID) },
    server: 'http://127.0.0.1:52011',
    name: 'repo',
    folder,
  });
}

function showCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CloudServerSchema.parse('https://ok.example.com'), accountId: 'a-1' },
      workspaceId: 'w-1',
      brainId: CloudBrainIdSchema.parse(BRAIN_ID),
    },
    name: 'Cloud project',
  });
}

const digest = await loneFileDigest('/Users/tester/notes.md');

function showLoneFile(path: string): void {
  enterLoneFile(
    { origin: 'http://127.0.0.1:52012', documentName: 'notes', fileName: 'notes.md', path },
    digest,
  );
}

function firstRender(platform: 'darwin' | 'linux' | 'win32'): Brain | null {
  vi.stubGlobal('window', { okDesktop: { platform } });
  let brain: Brain | null = null;
  renderToStaticMarkup(
    createElement(() => {
      brain = useBrain();
      return null;
    }),
  );
  return brain;
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

test.each([
  ['a brain', 'darwin', () => showLocalBrain('/Users/tester/repo'), '/Users/tester/repo', '/'],
  ['a brain', 'linux', () => showLocalBrain('/home/u/repo'), '/home/u/repo', '/'],
  ['a brain', 'win32', () => showLocalBrain('C:\\repo'), 'C:\\repo', '\\'],
  ['a lone file', 'darwin', () => showLoneFile('/Users/tester/notes.md'), '/Users/tester', '/'],
  ['a lone file', 'win32', () => showLoneFile('C:\\notes.md'), 'C:\\', '\\'],
] as const)(
  'a desktop window showing %s on %s knows its folder from the first render',
  (_shown, platform, show, contentDir, pathSeparator) => {
    show();

    expect(firstRender(platform)).toEqual({ contentDir, pathSeparator });
  },
);

test.each([
  ['a Cloud brain', showCloudBrain],
  ['a brain whose folder is not listed yet', () => showLocalBrain(null)],
])('a desktop window showing %s names no folder', (_shown, show) => {
  show();

  expect(firstRender('darwin')).toBeNull();
});
