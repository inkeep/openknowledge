import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { type AppLink, registerProtocolHandler } from './url-scheme.ts';

vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...actual.posix, default: actual.posix };
});

const executable = '/opt/OpenKnowledge/openknowledge';
const inNotes = (name: string) => `/home/jane/My notes/${name}`;
const addressOf = (path: string) => pathToFileURL(path, { windows: false }).href;

function routedFrom(args: readonly string[], delivery: string, isPackaged = true): AppLink[] {
  const events = new EventEmitter();
  const routed: AppLink[] = [];
  const control = registerProtocolHandler({
    app: {
      on: events.on.bind(events),
      whenReady: () => new Promise<void>(() => undefined),
      isPackaged,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    confirmLinkDestination() {
      throw new Error('The test link should not require destination confirmation.');
    },
    routeLink: (link) => {
      routed.push(link);
    },
    getInitialArgv: () => (delivery === 'cold' ? args : [executable]),
    onRelaunchWithoutTarget: () => undefined,
    platform: 'linux',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    setTimeout: () => undefined,
  });
  if (delivery === 'second-instance') events.emit('second-instance', {}, args);
  control.drainQueuedUrls();
  return routed;
}

const names = [
  'plan.md',
  'plan.MDX',
  '日本語 café.md',
  '100% complete.md',
  'literal%20name.md',
  'Q4 #1 & what next?.md',
];

describe.each(['cold', 'second-instance'])('a document handed to the Linux app, %s', (delivery) => {
  test.each(names)('opens %s given as a path and as a file address', (name) => {
    const path = inNotes(name);
    const opened = [{ kind: 'file', path }];
    expect(routedFrom([executable, path], delivery)).toEqual(opened);
    expect(routedFrom([executable, addressOf(path)], delivery)).toEqual(opened);
  });

  test.each(['notes.markdown', 'notes.mkd'])(
    'hands on %s, which the system also calls Markdown, so that the app can answer for it',
    (name) => {
      const path = inNotes(name);
      expect(routedFrom([executable, addressOf(path)], delivery)).toEqual([{ kind: 'file', path }]);
    },
  );

  test('leaves alone what is not a document on this computer', () => {
    const args = [
      executable,
      '--original-process-start-time=123',
      'relative.md',
      inNotes('photo.png'),
      addressOf(inNotes('photo.png')),
      'file://another-computer/share/plan.md',
      'file:///home/jane/%E0%A4%A.md',
      'file:///home/jane%2Fplan.md',
      'https://example.com/plan.md',
    ];
    expect(routedFrom(args, delivery)).toEqual([]);
  });

  test('opens nothing from an unpackaged app, whose own files are arguments too', () => {
    const path = inNotes('plan.md');
    expect(routedFrom([executable, path, addressOf(path)], delivery, false)).toEqual([]);
  });
});
