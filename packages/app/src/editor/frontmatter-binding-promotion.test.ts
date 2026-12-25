import { bindFrontmatterDoc, type FrontmatterBinding } from '@inkeep/openknowledge-core';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { subscribePreviewTabPromotion, withPreviewTabPromotion } from './preview-tab-promotion';

const PAGE = [
  '---',
  'title: Draft',
  'metadata:',
  '  version: "1"',
  '  tags:',
  '    - a',
  '    - b',
  '---',
  '',
].join('\n');

const onUserEdit = vi.fn();

beforeEach(() => {
  onUserEdit.mockClear();
  return subscribePreviewTabPromotion(onUserEdit);
});

function openProperties() {
  const doc = new Y.Doc();
  const source = doc.getText('source');
  source.insert(0, PAGE);
  const binding = bindFrontmatterDoc({ document: doc, on: () => {}, off: () => {} } as never);
  onTestFinished(() => binding.dispose());
  return { properties: withPreviewTabPromotion(binding, 'notes/thing'), source };
}

const EDITS = {
  patch: (properties) => properties.patch({ title: 'Published' }),
  rename: (properties) => properties.rename('title', 'name'),
  reorder: (properties) => properties.reorder(['metadata', 'title']),
  patchPath: (properties) => properties.patchPath(['metadata', 'version'], '2'),
  deletePath: (properties) => properties.deletePath(['metadata', 'version']),
  renamePath: (properties) => properties.renamePath(['metadata', 'version'], 'edition'),
  reorderPath: (properties) => properties.reorderPath(['metadata'], ['tags', 'version']),
  reorderSeqPath: (properties) => properties.reorderSeqPath(['metadata', 'tags'], [1, 0]),
} satisfies Partial<{
  [Method in keyof FrontmatterBinding]: (properties: FrontmatterBinding) => { ok: boolean };
}>;

test.each(Object.entries(EDITS))(
  'editing a property through %s changes it and keeps the preview tab',
  (_, edit) => {
    const { properties, source } = openProperties();

    expect(edit(properties)).toMatchObject({ ok: true });

    expect(source.toString()).not.toBe(PAGE);
    expect(onUserEdit).toHaveBeenCalledExactlyOnceWith('notes/thing');
  },
);

test('every way to edit a property is tried above', () => {
  const methods = Object.entries(openProperties().properties)
    .filter(([, value]) => typeof value === 'function')
    .map(([name]) => name);

  expect(methods.sort()).toEqual([...Object.keys(EDITS), 'current', 'subscribe', 'dispose'].sort());
});

test('a refused edit, and reading, leave the preview tab as it was', () => {
  const { properties, source } = openProperties();

  expect(properties.patch({ frontmatter: 'nope' }).ok).toBe(false);
  properties.current();
  properties.subscribe(() => {})();
  expect(source.toString()).toBe(PAGE);

  expect(onUserEdit).not.toHaveBeenCalled();
});
