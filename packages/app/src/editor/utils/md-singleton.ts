/**
 * Per precedent #idempotent-micromark-attachers, the underlying remark plugins are idempotent under re-entry, so one manager
 * safely serves every call.
 */

import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { getSchema } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';

let manager: MarkdownManager | null = null;
// precedent #project-scope-as-one-unit app-wide: the schema of a page holds no data of a brain
let schema: Schema | null = null;
// precedent #project-scope-as-one-unit app-wide: a Markdown parser holds no data of a brain
let editorContentManager: MarkdownManager | null = null;

export function getSharedMarkdownManager(): MarkdownManager {
  manager ||= new MarkdownManager({ extensions: sharedExtensions });
  return manager;
}

export function getSharedSchema(): Schema {
  schema ??= getSchema(sharedExtensions);
  return schema;
}

export function getEditorContentMarkdownManager(): MarkdownManager {
  editorContentManager ||= new MarkdownManager({
    extensions: sharedExtensions,
    unknownComponents: 'source',
  });
  return editorContentManager;
}
