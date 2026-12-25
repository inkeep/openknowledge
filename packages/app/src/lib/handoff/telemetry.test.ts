import { expect, test, vi } from 'vitest';
import { type HandoffStatsLine, recordHandoff } from './telemetry.ts';

const LINE: HandoffStatsLine = {
  target: 'claude-code',
  host: 'electron',
  outcome: 'ok',
  ts: '2026-04-22T01:55:00.000Z',
  scope: 'selection',
};

test('the desktop app is given the record as it is', async () => {
  const record = vi.fn(async () => {});
  await recordHandoff(LINE, { okDesktop: { shell: { recordHandoff: record } } });
  expect(record).toHaveBeenCalledExactlyOnceWith(LINE);
});

test('a browser tab records nothing and says nothing', async () => {
  const warn = vi.fn();
  await recordHandoff(LINE, { warn });
  expect(warn).not.toHaveBeenCalled();
});

test('a record the desktop app could not write is warned about, and never fails the opening', async () => {
  const warn = vi.fn();
  const record = async () => {
    throw new Error('EACCES: permission denied');
  };
  await recordHandoff(LINE, { warn, okDesktop: { shell: { recordHandoff: record } } });
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    '[handoff] recordHandoff IPC rejected (telemetry skipped): EACCES: permission denied',
  );
});
