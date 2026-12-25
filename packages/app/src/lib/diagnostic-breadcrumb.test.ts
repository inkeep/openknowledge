import { RENDERER_LOG_MAX_MESSAGE_BYTES } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { emitDiagnosticBreadcrumb, MAX_BREADCRUMB_CHARS } from './diagnostic-breadcrumb';

function captureInfo() {
  return vi.spyOn(console, 'info').mockImplementation(() => undefined);
}

function soleParsedCall(spy: ReturnType<typeof captureInfo>): Record<string, unknown> {
  expect(spy.mock.calls).toHaveLength(1);
  const [first, ...rest] = spy.mock.calls[0];
  expect(rest).toEqual([]);
  expect(typeof first).toBe('string');
  return JSON.parse(first as string) as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('emitDiagnosticBreadcrumb', () => {
  test('emits one console.info carrying every scalar field, zero, false and null included, and no undefined one', () => {
    const spy = captureInfo();
    emitDiagnosticBreadcrumb('ok-test-event', {
      documentPath: 'notes/a',
      scrollTop: 0,
      claimed: false,
      resolved: null,
      absent: undefined,
    });
    const parsed = soleParsedCall(spy);
    expect(parsed).toStrictEqual({
      event: 'ok-test-event',
      documentPath: 'notes/a',
      scrollTop: 0,
      claimed: false,
      resolved: null,
    });
  });

  test('a payload cannot rename its own event and hide from a grep', () => {
    const spy = captureInfo();
    emitDiagnosticBreadcrumb('ok-real-event', { event: 'ok-impostor', documentPath: 'notes/a' });
    expect(soleParsedCall(spy)).toEqual({ event: 'ok-real-event', documentPath: 'notes/a' });
  });

  test('drops a field that is no scalar and counts it, rather than losing the line or shipping unredactable depth', () => {
    const spy = captureInfo();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    emitDiagnosticBreadcrumb('ok-test-event', {
      cyclic,
      big: 10n,
      sym: Symbol('x'),
      fn: () => undefined,
      level: 2,
      index: 2,
    });
    expect(soleParsedCall(spy)).toEqual({
      event: 'ok-test-event',
      index: 2,
      droppedNonScalarFields: 4,
      droppedReservedFields: 1,
    });
  });

  test('a field named after a pino key is dropped, not left to corrupt the record', () => {
    const spy = captureInfo();
    emitDiagnosticBreadcrumb('ok-test-event', {
      level: 2,
      time: 1,
      pid: 2,
      hostname: 'h',
      msg: 'no',
      name: 'nope',
      runtime: 'nope',
      subsystem: 'nope',
      trace_id: 'nope',
      span_id: 'nope',
      trace_flags: 'nope',
      headingLevel: 2,
    });
    expect(soleParsedCall(spy)).toEqual({
      event: 'ok-test-event',
      headingLevel: 2,
      droppedReservedFields: 11,
    });
  });

  test('an oversized payload degrades to a parseable line instead of an unparseable one', () => {
    const spy = captureInfo();
    emitDiagnosticBreadcrumb('ok-test-event', {
      documentPath: 'x'.repeat(MAX_BREADCRUMB_CHARS),
      index: 4,
    });
    const parsed = soleParsedCall(spy);
    expect(parsed).toEqual({ event: 'ok-test-event', oversized: true, fieldCount: 2 });
    expect(JSON.stringify(parsed).length).toBeLessThan(MAX_BREADCRUMB_CHARS);
  });

  test('the cap keeps the documented headroom under the 8192 transport limit', () => {
    expect(MAX_BREADCRUMB_CHARS).toBeLessThanOrEqual(RENDERER_LOG_MAX_MESSAGE_BYTES / 2);
  });

  test('a payload sized exactly to the cap keeps every field', () => {
    const spy = captureInfo();
    const room =
      MAX_BREADCRUMB_CHARS -
      JSON.stringify({ event: 'ok-test-event', documentPath: '', index: 4 }).length;
    emitDiagnosticBreadcrumb('ok-test-event', { documentPath: 'x'.repeat(room), index: 4 });
    const parsed = soleParsedCall(spy);
    expect(parsed.index).toBe(4);
    expect(parsed.oversized).toBeUndefined();
  });
});
