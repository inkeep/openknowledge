import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import {
  getWatcherDecisionRingSnapshot,
  logWatcherDropSummary,
  recordWatcherDecision,
  resetWatcherDecisionDiagnostics,
} from './watcher-decisions.ts';

beforeEach(resetWatcherDecisionDiagnostics);
afterEach(resetWatcherDecisionDiagnostics);

const missing = (name: string) =>
  recordWatcherDecision('drop-read-failed', 'create', join('private', 'content', name));

describe('watcher decision ring', () => {
  test('dispatched markdown events are recorded with normalized paths', () => {
    recordWatcherDecision('dispatched', 'create', join('private', 'notes', 'guide.md'));
    const records = getWatcherDecisionRingSnapshot();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      decision: 'dispatched',
      kind: 'create',
      path: `...${sep}notes${sep}guide.md`,
      pathRole: 'content-md',
    });
    expect(records[0]?.ts).toBeGreaterThan(0);
  });

  test('ring is bounded: oldest decisions are evicted past capacity', () => {
    for (let i = 0; i < 300; i++) missing(`missing-${i}.md`);
    const records = getWatcherDecisionRingSnapshot();
    expect(records).toHaveLength(256);
    expect(records[0]?.path).toBe(`...${sep}content${sep}missing-44.md`);
    expect(records.at(-1)?.path).toBe(`...${sep}content${sep}missing-299.md`);
  });

  test('snapshot returns copies — mutating a returned record does not corrupt the ring', () => {
    missing('gone.md');
    const [record] = getWatcherDecisionRingSnapshot();
    expect.assert(record);
    record.path = 'mutated';
    expect(getWatcherDecisionRingSnapshot()[0]?.path).toBe(`...${sep}content${sep}gone.md`);
  });

  test('resetWatcherDecisionDiagnostics clears the ring', () => {
    missing('gone.md');
    expect(getWatcherDecisionRingSnapshot()).toHaveLength(1);
    resetWatcherDecisionDiagnostics();
    expect(getWatcherDecisionRingSnapshot()).toHaveLength(0);
  });
});

describe('watcher drop summary', () => {
  test('emits only when drops or overflow events accrued, with per-reason totals, then resets the window', ({
    onTestFinished,
  }) => {
    const info = vi.spyOn(getLogger('file-watcher'), 'info');
    onTestFinished(() => info.mockRestore());
    logWatcherDropSummary();
    expect(info).not.toHaveBeenCalled();
    missing('missing.md');
    logWatcherDropSummary();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      droppedSinceLastSummary: 1,
      dropTotals: { 'read-failed': 1 },
    });
    logWatcherDropSummary();
    expect(info).toHaveBeenCalledTimes(1);
  });
});
