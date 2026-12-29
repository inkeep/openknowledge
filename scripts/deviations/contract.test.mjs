import { expect, test } from 'vitest';
import { horizonProblem, reviewState, todayUtc, trackingProblems } from './contract.mjs';

const record = {
  issue: 'https://github.com/inkeep/fictional-fixture/issues/1',
  owner: 'team-a',
  until: '2024-02-29',
  reason: 'a known gap',
};
const fields = (entry, required = Object.keys(record), optional = []) =>
  trackingProblems(entry, { required, optional, owners: ['team-a', 'team-b'] });

test('an expired record remains valid and accepts either kind of issue', () => {
  expect(fields(record)).toEqual([]);
  expect(reviewState(record.until, '2024-03-01')).toBe('expired');
  for (const suffix of ['', '/a-title-slug']) {
    const issue = `https://linear.app/inkeep/issue/PRD-1234${suffix}`;
    expect(fields({ ...record, issue, owner: 'team-b' })).toEqual([]);
  }
});

test.each([
  ['issue', 'https://github.com/inkeep/fictional-fixture/pull/1'],
  ['issue', 'https://github.com/other/fictional-fixture/issues/1'],
  ['issue', 'https://linear.app/other/issue/PRD-1234'],
  ['owner', 'team-c'],
  ['until', '2027-02-29'],
  ['until', '2026-13-01'],
  ['until', '15/10/2026'],
])('refuses an invalid %s (%s)', (key, value) => {
  expect(fields({ ...record, [key]: value })).toEqual([expect.stringContaining(key)]);
});

test('requires an object and nonblank text in each required field', () => {
  for (const entry of [null, [], 'text', 7, undefined]) {
    expect(fields(entry)).toEqual(['is not an object']);
  }
  for (const key of Object.keys(record)) {
    for (const value of [undefined, null, '', ' \t', 7, ['text']]) {
      expect(fields({ ...record, [key]: value })).toEqual([`has no ${key}`]);
    }
  }
});

test('optional issues may be omitted but must be valid when present', () => {
  const check = (entry) => fields(entry, ['owner'], ['issue']);
  expect(check({ owner: 'team-a' })).toEqual([]);
  expect(check({ ...record, issue: '  ' })).toEqual(['has a blank issue']);
  expect(check({ ...record, issue: 'PRD-1' })).toEqual([expect.stringContaining('issue')]);
});

const day = '2026-10-12';

test('only dates beyond 90 days prevent admission', () => {
  expect(horizonProblem('2027-01-10', day)).toBeNull();
  expect(horizonProblem('2027-01-11', day)).toContain('90-day horizon');
  expect(horizonProblem('2027-01-11', '2026-10-13')).toBeNull();
  expect(horizonProblem('2026-01-01', day)).toBeNull();
  expect(horizonProblem('soon', day)).toBeNull();
  for (const invalid of ['2026-02-30', undefined]) {
    expect(() => horizonProblem('2026-11-01', invalid)).toThrow(/as-of day/);
  }
});

test('expiry starts the next UTC day and the review window includes both ends', () => {
  expect(todayUtc(new Date('2026-10-12T23:59:59Z'))).toBe(day);
  expect(todayUtc(new Date('2026-10-13T00:00:00Z'))).toBe('2026-10-13');
  expect(reviewState(day, day)).toBe('current');
  expect(reviewState('2026-10-11', day)).toBe('expired');
  expect(reviewState(day, day, { soonDays: 14 })).toBe('due-soon');
  expect(reviewState('2026-10-26', day, { soonDays: 14 })).toBe('due-soon');
  expect(reviewState('2026-10-27', day, { soonDays: 14 })).toBe('current');
  expect(reviewState(undefined, day)).toBe('undated');
  expect(reviewState('2026-02-30', day)).toBe('undated');
});
