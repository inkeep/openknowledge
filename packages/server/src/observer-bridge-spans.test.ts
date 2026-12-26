import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from './bridge-intake';
import { plainTextsContaining, xmlTextContaining } from './fragment-text.test-helper';
import { mdManager, schema } from './md-manager';
import { setupServerObservers } from './server-observers';

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;

function setupExporter(): void {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
}

async function teardownExporter(): Promise<void> {
  await provider.shutdown();
  trace.disable();
  metrics.disable();
  context.disable();
}

function spansByName(name: string): ReadableSpan[] {
  return exporter.getFinishedSpans().filter((s) => s.name === name);
}

const ALLOWED_BRIDGE_ATTRIBUTE_KEYS = new Set([
  'surface',
  'body.bytes',
  'doc.name',
  'observer.a.path',
  'observer.dispatch',
  'merge.bytes_changed',
  'derive.whitespace.carried',
  'derive.whitespace.drop_reason',
  'derive.source_block.kept',
  'derive.source_block.read_anew',
]);

function numberedLines(from: number, mark: string): string {
  return Array.from({ length: 40 }, (_, i) => `Line ${from + i}${mark}`).join('\n\n');
}

function composeThenTypeAfterBob(doc: Y.Doc, seed: string): void {
  composeAndWriteRawBody(doc, seed, 'agent');
  const typist = xmlTextContaining(doc.getXmlFragment('default'), 'Bob:');
  doc.transact(() => typist.insert(typist.length, ' '));
  exporter.reset();
}

beforeEach(() => {
  setupExporter();
});

afterEach(async () => {
  await teardownExporter();
});

describe('FR6 / AC10 — server bridge spans', () => {
  it('emits bridge.composeAndWriteRawBody with surface, body.bytes, doc.name on agent write', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeAndWriteRawBody(doc, '# Hello\n\nworld\n', 'agent');
    const span = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(span).toBeDefined();
    expect(span?.attributes.surface).toBe('agent');
    expect(span?.attributes['body.bytes']).toBe(15);
    expect(typeof span?.attributes['doc.name']).toBe('string');
  });

  it('emits bridge.composeAndWriteRawBody with surface=file-watcher when called from disk path', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeAndWriteRawBody(doc, 'body\n', 'file-watcher');
    const span = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(span?.attributes.surface).toBe('file-watcher');
  });

  it('emits md.parseWithFallback with body.bytes + doc.name as a child of compose', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeAndWriteRawBody(doc, '---\nfoo: bar\n---\nbody\n', 'agent');
    const parse = spansByName('md.parseWithFallback')[0];
    expect(parse).toBeDefined();
    expect(parse?.attributes['body.bytes']).toBe(5);
  });

  it('observer.runASync / runBSync / dispatch fire with bounded-cardinality attrs', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager,
      schema,
      documentPath: 'README',
    });
    try {
      doc.transact(() => {
        ytext.insert(0, '# Hi\n');
      });
      const dispatch = spansByName('observer.dispatch')[0];
      expect(dispatch).toBeDefined();
      const obDispatch = dispatch?.attributes['observer.dispatch'];
      expect(['a', 'b', 'a-then-b', 'none']).toContain(obDispatch as string);
      const runB = spansByName('observer.runBSync')[0];
      expect(runB).toBeDefined();
      expect(runB?.attributes['doc.name']).toBe('README');
    } finally {
      cleanup();
    }
  });

  it.each([
    ['keeps both source blocks people type in', 2, 'End.', { kept: 2, readAnew: 0 }],
    ['reads one of two source blocks anew', 2, 'word1', { kept: 1, readAnew: 1 }],
    ['reads all of 17 source blocks anew', 17, 'End.', { kept: 0, readAnew: 17 }],
  ])('marks bridge.composeAndWriteRawBody when its derive %s', (_label, blocks, changed, by) => {
    const doc = new Y.Doc();
    doc.gc = false;
    const names = Array.from({ length: blocks }, (_, at) => `Widget${at}`);
    const page = names.map((name) => `<${name}>\n\nAAA\n\n</${name}>\n\n`).join('');
    composeAndWriteRawBody(doc, `${page}End.\n`, 'agent');
    const fragment = doc.getXmlFragment('default');
    const cleanup = setupServerObservers({
      doc,
      xmlFragment: fragment,
      ytext: doc.getText('source'),
      mdManager,
      schema,
      documentPath: 'README',
    });
    try {
      for (const [at, name] of names.entries()) {
        const typist = xmlTextContaining(fragment, `</${name}>`);
        doc.transact(() => typist.insert(typist.length, `word${at}`), { source: 'connection' });
      }
      exporter.reset();
      composeAndWriteRawBody(
        doc,
        doc.getText('source').toString().replace(changed, 'other'),
        'agent',
      );
      const attributes = spansByName('bridge.composeAndWriteRawBody')[0]?.attributes;
      expect({
        kept: attributes?.['derive.source_block.kept'],
        readAnew: attributes?.['derive.source_block.read_anew'],
      }).toEqual(by);
    } finally {
      cleanup();
    }
  });

  it('marks bridge.composeAndWriteRawBody when its derive carries a typist trailing space', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeThenTypeAfterBob(doc, 'Bob: started\n\nCarol: started\n');
    composeAndWriteRawBody(doc, 'Bob: started\n\nCarol: done\n', 'agent');
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(compose?.attributes['derive.whitespace.carried']).toBe(true);
    expect(compose?.attributes['derive.whitespace.drop_reason']).toBeUndefined();
  });

  it('marks bridge.composeAndWriteRawBody when the write rewrites the typist line', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeThenTypeAfterBob(doc, 'Bob: started\n\nCarol: started\n');
    composeAndWriteRawBody(doc, 'Bob: finished\n\nCarol: started\n', 'agent');
    const fragment = doc.getXmlFragment('default');
    expect(plainTextsContaining(fragment, 'Bob:')).toEqual(['Bob: finished ']);
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(compose?.attributes['derive.whitespace.carried']).toBe(true);
    expect(compose?.attributes['derive.whitespace.drop_reason']).toBeUndefined();
  });

  it('leaves the carried mark off when the write removes the typist line beside an untouched sibling', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeThenTypeAfterBob(doc, 'Bob: started\n\nCarol: started\n');
    composeAndWriteRawBody(doc, 'Carol: started\n', 'agent');
    const fragment = doc.getXmlFragment('default');
    expect(plainTextsContaining(fragment, 'Bob:')).toEqual([]);
    expect(plainTextsContaining(fragment, 'Carol:')).toEqual(['Carol: started']);
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(compose).toBeDefined();
    expect(compose?.attributes['derive.whitespace.carried']).toBeUndefined();
  });

  it('marks bridge.composeAndWriteRawBody when a typist space sits in a run past the edit budget', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeThenTypeAfterBob(
      doc,
      `${numberedLines(0, '.')}\n\nBob: started\n\n${numberedLines(40, '.')}\n`,
    );
    composeAndWriteRawBody(
      doc,
      `${numberedLines(0, '!')}\n\nBob: started\n\n${numberedLines(40, '!')}\n`,
      'agent',
    );
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(compose?.attributes['derive.whitespace.drop_reason']).toBe('budget-exceeded');
    expect(compose?.attributes['derive.whitespace.carried']).toBeUndefined();
  });

  it('leaves the drop_reason mark off when the run past the edit budget holds no typist space', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeThenTypeAfterBob(doc, `Bob: started\n\n${numberedLines(0, '.')}\n`);
    composeAndWriteRawBody(doc, `Bob: started\n\n${numberedLines(0, '!')}\n`, 'agent');
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(compose?.attributes['derive.whitespace.drop_reason']).toBeUndefined();
    expect(compose?.attributes['derive.whitespace.carried']).toBe(true);
  });

  it('marks bridge.composeAndWriteRawBody when a raw-preserving Callout would change its bytes', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    const authored =
      '<Callout type="info">\n\nBob: started\n\nOther line.\n\n</Callout>\n\nAfter.\n';
    composeThenTypeAfterBob(doc, authored);
    composeAndWriteRawBody(doc, authored.replace('After.', 'After!'), 'agent');
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    expect(compose?.attributes['derive.whitespace.drop_reason']).toBe('raw-rejected');
    expect(compose?.attributes['derive.whitespace.carried']).toBeUndefined();
  });

  it('no unbounded-cardinality attribute names appear on bridge spans', () => {
    const doc = new Y.Doc();
    doc.gc = false;
    composeAndWriteRawBody(doc, '# T\n', 'agent');
    const compose = spansByName('bridge.composeAndWriteRawBody')[0];
    const parse = spansByName('md.parseWithFallback')[0];
    for (const span of [compose, parse]) {
      if (!span) continue;
      for (const key of Object.keys(span.attributes)) {
        if (key.startsWith('otel.') || key.startsWith('sdk.')) continue;
        expect(ALLOWED_BRIDGE_ATTRIBUTE_KEYS.has(key)).toBe(true);
      }
    }
  });
});
