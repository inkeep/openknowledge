import { Extension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { headlessEditor } from '@/editor/headless-editor.test-helper';
import {
  shouldInstallColdMountInstrumentation,
  wrapExtensionsWithTiming,
  wrapMethod,
} from './cold-mount-instrumentation';
import { getCollector } from './collector';

beforeEach(() => {
  getCollector()?.reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  performance.clearMeasures();
  getCollector()?.reset();
});

function marksNamed(prefix: string) {
  return (getCollector()?.marks.toArray() ?? []).filter(({ name }) => name.startsWith(prefix));
}

test('a timed extension still runs its own hooks, and leaves a mark for each', () => {
  const ran: string[] = [];
  const timed = wrapExtensionsWithTiming([
    Extension.create({
      name: 'wikiLinkEmbed',
      onBeforeCreate: () => ran.push('onBeforeCreate'),
      onCreate: () => ran.push('onCreate'),
      onUpdate: () => ran.push('onUpdate'),
      onDestroy: () => ran.push('onDestroy'),
    }),
    Extension.create({ name: 'hookless' }),
  ]);
  const editor = headlessEditor({
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    extensions: [StarterKit, ...timed],
  });
  editor.emit('create', { editor });
  editor.commands.insertContent({ type: 'text', text: 'x' });
  editor.destroy();

  const hooks = ['onBeforeCreate', 'onCreate', 'onUpdate', 'onDestroy'];
  expect(ran).toEqual(hooks);
  expect(
    marksNamed('ok/cold/ext-wiki-link-embed-').map(({ name, properties }) => [
      name.replace('ok/cold/ext-wiki-link-embed-', ''),
      properties?.ext,
      properties?.hook,
    ]),
  ).toEqual([
    ['on-before-create', 'wikiLinkEmbed', 'onBeforeCreate'],
    ['on-create', 'wikiLinkEmbed', 'onCreate'],
    ['on-update', 'wikiLinkEmbed', 'onUpdate'],
    ['on-destroy', 'wikiLinkEmbed', 'onDestroy'],
  ]);
  expect(marksNamed('ok/cold/ext-hookless-')).toHaveLength(4);
});

test('timing is on while developing, and in a production build only when it asks with exactly 1', () => {
  const extension = Extension.create({ name: 'probe' });
  const answers = [
    { PROD: false, asked: '' },
    { PROD: true, asked: '' },
    { PROD: true, asked: 'true' },
    { PROD: true, asked: '1' },
  ].map(({ PROD, asked }) => {
    vi.stubEnv('PROD', PROD);
    vi.stubEnv('VITE_OK_PERF_INSTRUMENT', asked);
    const [wrapped] = wrapExtensionsWithTiming([extension]);
    return { installs: shouldInstallColdMountInstrumentation(), wraps: wrapped !== extension };
  });

  expect(answers).toEqual([
    { installs: true, wraps: true },
    { installs: false, wraps: false },
    { installs: false, wraps: false },
    { installs: true, wraps: true },
  ]);
});

test('a timed method that throws throws its own error, and its mark says so', () => {
  const failure = new Error('the editor refused');
  const describeResult = vi.fn(() => ({}));
  const target = {
    mount(): void {
      throw failure;
    },
  };
  wrapMethod(target, 'mount', 'ok/cold/refused', describeResult);

  expect(() => target.mount()).toThrow(failure);
  expect(describeResult).not.toHaveBeenCalled();
  expect(marksNamed('ok/cold/refused').map(({ properties }) => properties?.threw)).toEqual([true]);
});

test('a timed method answers as before even when describing the call fails', () => {
  const target = {
    size: 3,
    grow(by: number): number {
      return this.size + by;
    },
  };
  wrapMethod(target, 'grow', 'ok/cold/described', () => {
    throw new Error('no document yet');
  });

  expect(target.grow(4)).toBe(7);
  expect(marksNamed('ok/cold/described').map(({ properties }) => properties)).toEqual([
    expect.objectContaining({ threw: false, 'instrumentation-error': 'no document yet' }),
  ]);
});
