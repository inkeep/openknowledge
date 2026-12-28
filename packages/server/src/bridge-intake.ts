/**
 * The three sibling write-side primitives for the Y.Text-is-truth contract (precedent #ytext-is-truth):
 * `composeAndWriteRawBody`, `replaceRawBody` and `deriveFragmentFromYtext`, each owning one
 * paired-write semantics. No primitive calls `doc.transact()`; the caller wraps.
 */
import {
  applyFastDiff,
  applyFrontmatterDiff,
  type TextEdits,
  textAtOffset,
} from '@inkeep/openknowledge-core/bridge/apply-diff';
import { parsedBodyOf } from '@inkeep/openknowledge-core/bridge/doc-boundary-space';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { parseWithFallback } from '@inkeep/openknowledge-core/markdown';
import type { JSONContent } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { deriveAppendedTail, rememberDerivedSource } from './bridge-appended-tail.ts';
import {
  withPreservedFragmentOnlyState,
  withSourceBlocksBeingTypedIn,
} from './bridge-fragment-only-state.ts';
import type { DeriveLossDetectOptions } from './bridge-loss-detector.ts';
import { mdManager, schema } from './md-manager.ts';
import { getLogger } from './runtime-logger.ts';
import { type AgentWriteContext, isStagingRequest } from './storage/providers.ts';
import { setActiveSpanAttributes, withSpanSync } from './telemetry-api.ts';
import { withWaitingSpelling } from './waiting-spelling.ts';

const log = getLogger('bridge-derive-loss');

interface EmbedResolverContext {
  resolveEmbed: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  sourcePath: string;
}

type EmbedResolverArg = EmbedResolverContext | false | undefined;

export interface PrecomputedParse {
  rawContent: string;
  parsedJson: JSONContent;
}

function parseBodyWithPrecompute(
  document: Y.Doc,
  rawContent: string,
  embedResolver: EmbedResolverArg,
  precomputed: PrecomputedParse | undefined,
): { parsedJson: JSONContent; strict: boolean | undefined } {
  if (precomputed !== undefined && precomputed.rawContent === rawContent) {
    return { parsedJson: precomputed.parsedJson, strict: undefined };
  }
  const body = parsedBodyOf(rawContent);
  return withSpanSync(
    'md.parseWithFallback',
    { attributes: { 'body.bytes': body.length, 'doc.name': document.guid } },
    () => {
      const parseOpts = buildParseOpts(embedResolver);
      let strict = true;
      const parsedJson = parseWithFallback(body, {
        parse: (markdown) => {
          try {
            return mdManager.parse(markdown, parseOpts);
          } catch (error) {
            strict = false;
            throw error;
          }
        },
      });
      return { parsedJson, strict };
    },
  );
}

function buildParseOpts(embedResolver: EmbedResolverArg):
  | {
      resolveEmbed: EmbedResolverContext['resolveEmbed'];
      resolveSize?: EmbedResolverContext['resolveSize'];
      sourcePath: string;
    }
  | undefined {
  return embedResolver
    ? {
        resolveEmbed: embedResolver.resolveEmbed,
        resolveSize: embedResolver.resolveSize,
        sourcePath: embedResolver.sourcePath,
      }
    : undefined;
}

function serializeFragmentBody(xmlFragment: Y.XmlFragment): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON());
}

function reportPairedDeriveLoss(
  detect: DeriveLossDetectOptions,
  pendingBody: string,
  pmNode: PMNode,
  xmlFragment: Y.XmlFragment,
  parseOpts: ReturnType<typeof buildParseOpts>,
): void {
  const rebuiltBody = serializeFragmentBody(xmlFragment);
  const ytextDerivedBody = mdManager.serialize(pmNode.toJSON());
  const baselineBody = mdManager.serialize(
    mdManager.parseWithFallback(parsedBodyOf(detect.baselineFullMd), parseOpts),
  );
  detect.report({
    pendingBody,
    baselineBody,
    ytextDerivedBody,
    rebuiltBody,
  });
}

export function observeAppliedDeriveLoss<T>(
  documentPath: string,
  document: Y.Doc,
  report: DeriveLossDetectOptions['report'],
  embedResolver: EmbedResolverArg,
  apply: () => T,
): T {
  const xmlFragment = document.getXmlFragment('default');
  const baselineFullMd = document.getText('source').toString();
  let pendingBody: string;
  try {
    pendingBody = serializeFragmentBody(xmlFragment);
  } catch (error) {
    log.warn(
      { 'doc.name': documentPath, err: error },
      'Derive-loss detection could not read the open document before a committed publish, so the publish goes ahead unchecked',
    );
    return apply();
  }
  const result = apply();
  try {
    const parseOpts = buildParseOpts(embedResolver);
    const source = withWaitingSpelling(document, document.getText('source').toString());
    reportPairedDeriveLoss(
      { report, baselineFullMd },
      pendingBody,
      withSourceBlocksBeingTypedIn(
        xmlFragment,
        schema,
        schema.nodeFromJSON(mdManager.parseWithFallback(parsedBodyOf(source), parseOpts)),
        source,
        parseOpts,
      ),
      xmlFragment,
      parseOpts,
    );
  } catch (error) {
    log.warn(
      { 'doc.name': documentPath, err: error },
      'Derive-loss detection failed after a committed publish was applied, so the publish stands unchecked',
    );
  }
  return result;
}

/**
 * Applies raw composed bytes to Y.Text via an incremental line-aligned diff and derives
 * XmlFragment via parse. Must run inside an outer `doc.transact(..., origin)` block for atomicity
 * and the per-session frozen origin identity (precedent #per-session-actor-identity).
 */
export type ComposeWriteSurface =
  | 'agent'
  | 'file-watcher'
  | 'managed-rename'
  | 'undo'
  | 'frontmatter';

function writeSource(
  ytext: Y.Text,
  before: string,
  after: string,
  writeBody: typeof applyFastDiff,
): void {
  if (before === after) return;
  const head = Number(before.startsWith('\uFEFF'));
  const nextHead = Number(after.startsWith('\uFEFF'));
  const text = textAtOffset(ytext, head);
  const old = stripFrontmatter(before.slice(head));
  const next = stripFrontmatter(after.slice(nextHead));
  if (next.frontmatter) applyFrontmatterDiff(text, old.frontmatter, next.frontmatter);
  if (old.body !== next.body) {
    const offset = (next.frontmatter || old.frontmatter).length;
    writeBody(textAtOffset(text, offset), old.body, next.body);
  }
  if (!next.frontmatter) text.delete(0, old.frontmatter.length);
  if (head > nextHead) ytext.delete(0, head);
  if (nextHead > head) ytext.insert(0, '\uFEFF');
}

function replaceBody(text: TextEdits, before: string, after: string): void {
  text.delete(0, before.length);
  text.insert(0, after);
}

export function composeAndWriteRawBody(
  document: Y.Doc,
  rawContent: string,
  surface: ComposeWriteSurface,
  embedResolver?: EmbedResolverArg,
  precomputed?: PrecomputedParse,
  detect?: DeriveLossDetectOptions,
  liveDocument?: Y.Doc,
  write?: AgentWriteContext,
): void {
  withSpanSync(
    'bridge.composeAndWriteRawBody',
    {
      attributes: {
        surface,
        'body.bytes': rawContent.length,
        'doc.name': document.guid,
      },
    },
    () => {
      const xmlFragment = document.getXmlFragment('default');
      const ytext = document.getText('source');
      const currentYText = ytext.toString();
      const remembering =
        precomputed === undefined && detect === undefined ? liveDocument : undefined;

      if (
        remembering !== undefined &&
        deriveAppendedTail(
          document,
          remembering,
          currentYText,
          rawContent,
          buildParseOpts(embedResolver),
          write && ((stateGrowth) => write.admit(rawContent, stateGrowth)),
        )
      ) {
        setActiveSpanAttributes({ 'bridge.derive': 'appended-tail' });
        return;
      }
      write?.admit(rawContent, 'unbounded');

      const source = withWaitingSpelling(document, rawContent);
      const { parsedJson, strict } = parseBodyWithPrecompute(
        document,
        source,
        embedResolver,
        precomputed,
      );
      const read = schema.nodeFromJSON(parsedJson);
      const pmNode = withSourceBlocksBeingTypedIn(
        xmlFragment,
        schema,
        read,
        source,
        buildParseOpts(embedResolver),
      );

      const pendingBody = detect ? serializeFragmentBody(xmlFragment) : undefined;

      const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

      writeSource(ytext, currentYText, rawContent, applyFastDiff);

      const meta = { mapping: new Map(), isOMark: new Map() };
      updateYFragment(document, xmlFragment, derivedNode, meta);
      if (remembering !== undefined && strict !== undefined && pmNode === read) {
        rememberDerivedSource(remembering, rawContent, strict);
      }

      if (detect && pendingBody !== undefined) {
        reportPairedDeriveLoss(
          detect,
          pendingBody,
          pmNode,
          xmlFragment,
          buildParseOpts(embedResolver),
        );
      }
    },
    isStagingRequest,
  );
}

export function replaceRawBody(
  document: Y.Doc,
  rawContent: string,
  embedResolver?: EmbedResolverArg,
  precomputed?: PrecomputedParse,
  detect?: DeriveLossDetectOptions,
): void {
  withSpanSync(
    'bridge.replaceRawBody',
    {
      attributes: {
        'body.bytes': rawContent.length,
        'doc.name': document.guid,
      },
    },
    () => {
      const xmlFragment = document.getXmlFragment('default');
      const ytext = document.getText('source');

      const source = withWaitingSpelling(document, rawContent);
      const { parsedJson } = parseBodyWithPrecompute(document, source, embedResolver, precomputed);
      const pmNode = withSourceBlocksBeingTypedIn(
        xmlFragment,
        schema,
        schema.nodeFromJSON(parsedJson),
        source,
        buildParseOpts(embedResolver),
      );

      const pendingBody = detect ? serializeFragmentBody(xmlFragment) : undefined;

      const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

      writeSource(ytext, ytext.toString(), rawContent, replaceBody);

      const meta = { mapping: new Map(), isOMark: new Map() };
      updateYFragment(document, xmlFragment, derivedNode, meta);

      if (detect && pendingBody !== undefined) {
        reportPairedDeriveLoss(
          detect,
          pendingBody,
          pmNode,
          xmlFragment,
          buildParseOpts(embedResolver),
        );
      }
    },
  );
}

/**
 * Pre-state contract: `Y.UndoManager.undo()` has already mutated ytext to the post-undo bytes
 * (those bytes ARE the user's intended post-undo source form per Y.Text-is-truth, precedent #ytext-is-truth).
 */
export function deriveFragmentFromYtext(
  document: Y.Doc,
  embedResolver?: EmbedResolverArg,
  detect?: DeriveLossDetectOptions,
): void {
  const xmlFragment = document.getXmlFragment('default');

  const fullMd = withWaitingSpelling(document, document.getText('source').toString());
  const parseOpts = buildParseOpts(embedResolver);
  const parsedJson = mdManager.parseWithFallback(parsedBodyOf(fullMd), parseOpts);
  const pmNode = withSourceBlocksBeingTypedIn(
    xmlFragment,
    schema,
    schema.nodeFromJSON(parsedJson),
    fullMd,
    parseOpts,
  );

  const pendingBody = detect ? serializeFragmentBody(xmlFragment) : undefined;

  const derivedNode = withPreservedFragmentOnlyState(xmlFragment, schema, pmNode);

  const meta = { mapping: new Map(), isOMark: new Map() };
  updateYFragment(document, xmlFragment, derivedNode, meta);

  if (detect && pendingBody !== undefined) {
    reportPairedDeriveLoss(detect, pendingBody, pmNode, xmlFragment, parseOpts);
  }
}
