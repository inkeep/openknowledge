import { detectFmRegion, type RenderWarning } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { isTextOnlyDoc } from './cc1-broadcast.ts';
import { structureMdManager } from './md-manager.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('mermaid-validator');

const MAX_FENCE_BYTES = 100_000;
const MAX_FENCE_LINES = 2_000;
const MAX_FENCES_PARSED = 20;
const TOTAL_PARSE_BUDGET_MS = 2_000;
const MAX_WARNINGS = 10;
const MAX_MESSAGE_CHARS = 500;
const MAX_FIRST_LINE_CHARS = 200;
const OPENS_MERMAID_FENCE = /(?:`{3}|~{3})[ \t]*mermaid|<MermaidFence\b/;

interface MermaidFence {
  firstLine: string;
  body: string;
}

export type MermaidParseApi = {
  parse(text: string): Promise<unknown>;
};

export type MermaidImporter = () => Promise<MermaidParseApi | null>;

let importerOverride: MermaidImporter | null = null;
let testGeneration = 0;

export function setMermaidImporterForTests(importer: MermaidImporter | null): void {
  importerOverride = importer;
  testGeneration += 1;
}

export function extractMermaidFences(body: string): MermaidFence[] {
  const fences: MermaidFence[] = [];
  const visit = (node: JSONContent): void => {
    const chart: unknown =
      node.attrs?.componentName === 'MermaidFence' ? node.attrs.props?.chart : undefined;
    if (typeof chart === 'string') {
      const firstLine = chart.trimStart().split('\n', 1)[0]?.trimEnd() ?? '';
      fences.push({ firstLine: firstLine.slice(0, MAX_FIRST_LINE_CHARS), body: chart });
    }
    for (const child of node.content ?? []) visit(child);
  };
  visit(structureMdManager.parseWithFallback(body));
  return fences;
}

export type MermaidModule = MermaidParseApi & {
  initialize(config: Record<string, unknown>): void;
};

export async function readyMermaid(mermaid: MermaidModule): Promise<MermaidParseApi> {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
  });
  await mermaid.parse('graph LR\n A-->B');
  return mermaid;
}

function isEnvironmentFailure(err: unknown): boolean {
  return (
    err instanceof TypeError || (err instanceof Error && 'code' in err && err.code === 'INTERNAL')
  );
}

function errorLine(err: unknown): number | undefined {
  return err instanceof Error && 'line' in err && typeof err.line === 'number' && err.line > 0
    ? err.line
    : undefined;
}

export type MermaidFenceValidator = (
  ytextSnapshot: string,
  documentPath: string,
) => Promise<RenderWarning[] | undefined | null>;

export function createMermaidFenceValidator(load: MermaidImporter): MermaidFenceValidator {
  let initPromise: Promise<MermaidParseApi | null> | null = null;
  let initGeneration = testGeneration;
  const getMermaid = (documentPath: string): Promise<MermaidParseApi | null> => {
    if (initGeneration !== testGeneration) {
      initPromise = null;
      initGeneration = testGeneration;
    }
    initPromise ??= (importerOverride ?? load)().catch((err) => {
      log.warn(
        { err, 'doc.name': documentPath },
        'mermaid validator unavailable — render validation disabled for this process',
      );
      return null;
    });
    return initPromise;
  };
  return (ytextSnapshot, documentPath) => validateFences(ytextSnapshot, documentPath, getMermaid);
}

async function validateFences(
  ytextSnapshot: string,
  documentPath: string,
  getMermaid: (documentPath: string) => Promise<MermaidParseApi | null>,
): Promise<RenderWarning[] | undefined | null> {
  try {
    if (isTextOnlyDoc(documentPath) || !OPENS_MERMAID_FENCE.test(ytextSnapshot)) return undefined;
    const startedAt = performance.now();
    const { body } = detectFmRegion(ytextSnapshot);
    const fences = extractMermaidFences(body);
    if (fences.length === 0) return undefined;

    const mermaid = await getMermaid(documentPath);
    if (mermaid === null) return null;
    const parseStartedAt = performance.now();

    const warnings: RenderWarning[] = [];
    let parsed = 0;
    for (let i = 0; i < fences.length && warnings.length < MAX_WARNINGS; i++) {
      if (parsed >= MAX_FENCES_PARSED) break;
      if (performance.now() - parseStartedAt > TOTAL_PARSE_BUDGET_MS) {
        log.debug(
          { 'doc.name': documentPath, skippedFrom: i + 1, fences: fences.length },
          'mermaid validation budget exceeded — remaining fences skipped',
        );
        break;
      }
      const fence = fences[i];
      if (fence === undefined) continue;
      if (fence.body.length > MAX_FENCE_BYTES || fence.body.split('\n').length > MAX_FENCE_LINES) {
        log.debug(
          { 'doc.name': documentPath, fenceIndex: i + 1 },
          'mermaid fence over validation caps — skipped',
        );
        continue;
      }
      try {
        parsed++;
        await mermaid.parse(fence.body);
      } catch (err) {
        if (isEnvironmentFailure(err)) {
          log.debug(
            { err, 'doc.name': documentPath, fenceIndex: i + 1 },
            'mermaid validation skipped fence — environment failure',
          );
          continue;
        }
        const rawMessage = err instanceof Error ? err.message : String(err);
        const message = rawMessage.slice(0, MAX_MESSAGE_CHARS);
        const line = errorLine(err);
        warnings.push({
          kind: 'mermaid_parse_error',
          fenceIndex: i + 1,
          fenceFirstLine: fence.firstLine,
          message,
          ...(line !== undefined ? { line } : {}),
        });
      }
    }
    const durationMs = Math.round(performance.now() - startedAt);
    if (warnings.length === 0) {
      if (durationMs > 250) {
        log.debug(
          { 'doc.name': documentPath, durationMs, fences: fences.length },
          'mermaid validation slow (no warnings)',
        );
      }
      return undefined;
    }
    log.debug(
      { 'doc.name': documentPath, count: warnings.length, durationMs },
      'mermaid render warnings emitted',
    );
    return warnings;
  } catch (err) {
    log.warn(
      { err, 'doc.name': documentPath },
      'mermaid validation errored unexpectedly — skipped',
    );
    return null;
  }
}
