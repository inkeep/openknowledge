import { createRequire } from 'node:module';
import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import * as yTiptap from '@tiptap/y-tiptap';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';

type Binding = {
  readonly Y: typeof Y;
  readonly yTiptap: typeof yTiptap;
  readonly schema: Schema;
};

const esmSchema = getSchema(sharedExtensions);
const requireFromApp = createRequire(import.meta.url);
const requireFromBinding = createRequire(requireFromApp.resolve('@tiptap/y-tiptap'));
const commonJsModel: typeof import('@tiptap/pm/model') = requireFromBinding('prosemirror-model');

const bindings: ReadonlyArray<readonly [string, Binding]> = [
  ['ESM', { Y, yTiptap, schema: esmSchema }],
  [
    'CommonJS',
    {
      Y: requireFromBinding('yjs'),
      yTiptap: requireFromApp('@tiptap/y-tiptap'),
      schema: new commonJsModel.Schema({
        ...esmSchema.spec,
        nodes: esmSchema.spec.nodes.toObject(),
        marks: esmSchema.spec.marks.toObject(),
      }),
    },
  ],
];

const markdown = new MarkdownManager({ extensions: sharedExtensions });

describe('list dragging with the production collaboration binding', () => {
  test.each(bindings)(
    '%s returns null for missing sibling mappings at either traversal depth',
    (_name, binding) => {
      const doc = new binding.Y.Doc();
      onTestFinished(() => doc.destroy());
      const fragment = doc.getXmlFragment('default');
      binding.yTiptap.prosemirrorJSONToYXmlFragment(
        binding.schema,
        markdown.parse('- A\n- B\n- C\n'),
        fragment,
      );
      const { mapping } = binding.yTiptap.initProseMirrorDoc(fragment, binding.schema);
      const list = fragment.get(0);
      if (!(list instanceof binding.Y.XmlElement)) throw new Error('Expected a shared list');
      const first = list.get(0);
      const last = list.get(2);
      if (!(first instanceof binding.Y.XmlElement) || !(last instanceof binding.Y.XmlElement))
        throw new Error('Expected shared list items');
      const anchors = [
        binding.Y.createRelativePositionFromTypeIndex(list, 2),
        binding.Y.createRelativePositionFromTypeIndex(last, 0),
      ];
      for (const anchor of anchors) {
        expect(
          binding.yTiptap.relativePositionToAbsolutePosition(doc, fragment, anchor, mapping),
        ).not.toBeNull();
      }
      expect(mapping.delete(first)).toBe(true);
      for (const anchor of anchors) {
        expect(
          binding.yTiptap.relativePositionToAbsolutePosition(doc, fragment, anchor, mapping),
        ).toBeNull();
      }
    },
  );
});
