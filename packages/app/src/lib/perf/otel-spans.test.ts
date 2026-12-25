import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  __coldMountSpanCount,
  __resetColdMountSpans,
  emitColdMountChild,
  finalizeColdMountSpan,
} from './otel-spans';

const MOUNTS_REMEMBERED = 1024;
const AT = Date.UTC(2026, 11, 3, 15, 0, 0);

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;
let sdkFails = false;

function failWhenAsked(): void {
  if (sdkFails) throw new Error('the trace SDK failed');
}

const unreliable: SpanProcessor = {
  onStart: failWhenAsked,
  onEnd: failWhenAsked,
  forceFlush: async () => {},
  shutdown: async () => {},
};

beforeEach(() => {
  __resetColdMountSpans();
  trace.disable();
  context.disable();
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter), unreliable],
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

afterEach(async () => {
  sdkFails = false;
  __resetColdMountSpans();
  await provider.shutdown();
  trace.disable();
  context.disable();
});

function finished(name: string) {
  return exporter.getFinishedSpans().filter((span) => span.name === name);
}

test('every step of a mount hangs off one cold-mount span, which carries the first step’s attributes', () => {
  emitColdMountChild('mount-1', 'ok.provider-pool.open', { 'doc.name': 'first' }, AT, AT + 5);
  emitColdMountChild('mount-2', 'ok.provider-pool.open', { 'doc.name': 'other' }, AT, AT + 5);
  emitColdMountChild(
    'mount-1',
    'ok.sync-promise',
    { 'doc.name': 'second', elapsed_ms: 38 },
    AT + 2,
    AT + 40,
  );
  finalizeColdMountSpan('mount-1', AT + 40);

  const [root, ...others] = finished('ok.cold-mount');
  expect(others).toEqual([]);
  expect(root?.attributes).toEqual({ 'mount.id': 'mount-1', 'doc.name': 'first' });
  expect(
    exporter
      .getFinishedSpans()
      .filter((span) => span.parentSpanContext?.spanId === root?.spanContext().spanId)
      .map(({ name, attributes }) => ({ name, attributes })),
  ).toEqual([
    { name: 'ok.provider-pool.open', attributes: { 'mount.id': 'mount-1', 'doc.name': 'first' } },
    {
      name: 'ok.sync-promise',
      attributes: { 'mount.id': 'mount-1', 'doc.name': 'second', elapsed_ms: 38 },
    },
  ]);
});

test('a finished mount ends its span once, and a step that arrives late opens no second one', () => {
  emitColdMountChild('mount', 'ok.sync-promise', {}, AT, AT + 10);
  finalizeColdMountSpan('mount', AT + 10);
  finalizeColdMountSpan('mount', AT + 20);
  emitColdMountChild('mount', 'ok.mount-promise', {}, AT + 5, AT + 30);

  expect(finished('ok.cold-mount')).toHaveLength(1);
  expect(finished('ok.mount-promise').map(({ attributes }) => attributes['mount.id'])).toEqual([
    'mount',
  ]);
  expect(__coldMountSpanCount()).toBe(0);
});

test('a finished mount is remembered until 1,024 others have finished', () => {
  const lateStep = (mountId: string) =>
    emitColdMountChild(mountId, 'ok.mount-promise', {}, AT, AT + 10);
  for (let mount = 0; mount < MOUNTS_REMEMBERED; mount += 1)
    finalizeColdMountSpan(`mount-${mount}`);
  finalizeColdMountSpan(`mount-${MOUNTS_REMEMBERED - 1}`);
  lateStep('mount-0');
  expect(__coldMountSpanCount()).toBe(0);

  finalizeColdMountSpan('one-more');
  lateStep('mount-0');
  expect(__coldMountSpanCount()).toBe(1);
  lateStep('one-more');
  expect(__coldMountSpanCount()).toBe(1);
});

test('at most 1,024 mounts are open at once: the oldest ends when another starts', () => {
  const open = (mountId: string) =>
    emitColdMountChild(mountId, 'ok.provider-pool.open', {}, AT, AT + 5);
  for (let mount = 0; mount < MOUNTS_REMEMBERED; mount += 1) open(`mount-${mount}`);
  expect(finished('ok.cold-mount')).toEqual([]);

  open('one-more');

  expect(finished('ok.cold-mount').map(({ attributes }) => attributes['mount.id'])).toEqual([
    'mount-0',
  ]);
  expect(__coldMountSpanCount()).toBe(MOUNTS_REMEMBERED);
});

test('a failing trace SDK does not reach the page mount that reports to it', () => {
  emitColdMountChild('mount', 'ok.provider-pool.open', {}, AT, AT + 5);
  sdkFails = true;

  expect(() => {
    emitColdMountChild('mount', 'ok.sync-promise', {}, AT, AT + 5);
    finalizeColdMountSpan('mount', AT + 5);
  }).not.toThrow();
  expect(__coldMountSpanCount()).toBe(0);
});
