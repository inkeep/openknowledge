import { carryCommentThreadMarks } from '@inkeep/openknowledge-core/comments/thread-mark-bridge';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { getLogger } from '../runtime-logger.ts';

const log = getLogger('comments.passages');

/**
 * UPSTREAM(@tiptap/y-tiptap@3.0.7): `marksToAttributes` keys a mark as `<name>` or, for a
 * self-overlapping mark such as this one, `<name>--<attrsHash>`; a mark carried on an element node
 * is that same key behind the `ymark:` attribute prefix added by
 * `patches/@tiptap%2Fy-tiptap@3.0.7.patch`. `mark-bridge.test.ts` pins both
 * encodings against a real `updateYFragment` round trip, so an upgrade that re-spells them fails
 * there rather than silently dropping every comment anchor on the next rebuild.
 */
const YMARK_ATTRIBUTE_PREFIX = 'ymark:';

function namesThreadMark(key: string): boolean {
  const withoutPrefix = key.startsWith(YMARK_ATTRIBUTE_PREFIX)
    ? key.slice(YMARK_ATTRIBUTE_PREFIX.length)
    : key;
  const hashAt = withoutPrefix.indexOf('--');
  const name = hashAt === -1 ? withoutPrefix : withoutPrefix.slice(0, hashAt);
  return name === COMMENT_THREAD_MARK_NAME;
}

interface FormattedDeltaOp {
  readonly attributes?: Record<string, unknown>;
}

function carriesThreadFormat(node: Y.XmlElement | Y.XmlText | Y.XmlHook): boolean {
  if (node instanceof Y.XmlText) {
    for (const op of node.toDelta() as FormattedDeltaOp[]) {
      for (const key in op.attributes) {
        if (namesThreadMark(key)) return true;
      }
    }
    return false;
  }
  if (node instanceof Y.XmlElement) {
    for (const key in node.getAttributes()) {
      if (namesThreadMark(key)) return true;
    }
    for (const child of node.toArray()) {
      if (carriesThreadFormat(child)) return true;
    }
  }
  return false;
}

export function fragmentHasCommentThreadMark(xmlFragment: Y.XmlFragment): boolean {
  for (const child of xmlFragment.toArray()) {
    if (carriesThreadFormat(child)) return true;
  }
  return false;
}

export function withPreservedCommentThreadMarks(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  pmNode: PMNode,
  fragmentRoot?: PMNode,
): PMNode {
  if (!fragmentHasCommentThreadMark(xmlFragment)) return pmNode;
  try {
    const marked = carryCommentThreadMarks(
      fragmentRoot ?? yXmlFragmentToProseMirrorRootNode(xmlFragment, schema),
      pmNode,
    );
    if (marked.textContent === pmNode.textContent) return marked;
    throw new Error('Carrying the markers changed the text of the page');
  } catch (error) {
    const docId = xmlFragment.doc?.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY);
    log.warn({ docId, err: error }, 'Comments left without their page markers');
    return pmNode;
  }
}
