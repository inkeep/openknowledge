import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  cloudMoveRefusalLines,
  findStartErrorMarker,
  formatStartErrorMarker,
  isLocalImportProgressFresh,
  parseLocalImportProgress,
} from './local-import-progress.ts';

describe('start error marker', () => {
  test('keeps only the lock detail immediately before the last valid refusal', () => {
    const refusal = { kind: 'project-open-refused', message: 'Cannot start' } as const;
    const detail =
      'OK_START_LOCK_REFUSAL {"reason":"remove-error","lockPath":"notes/server.lock","code":"EPERM"}';
    const latest = `${formatStartErrorMarker(refusal)}OK_START_ERROR {incomplete`;
    expect(findStartErrorMarker(`${detail}\n${latest}`)).toEqual({
      ...refusal,
      lockRefusal: { reason: 'remove-error', lockPath: 'notes/server.lock', code: 'EPERM' },
    });
    expect(findStartErrorMarker(`${detail}\n${formatStartErrorMarker(refusal)}${latest}`)).toEqual(
      refusal,
    );
  });

  test('round-trips through noisy stderr and ignores malformed markers', () => {
    const marker = { kind: 'project-database-missing', databasePath: '/x/project.sqlite' } as const;
    const stderr = `warn: something\nOK_START_ERROR {oops}\n${formatStartErrorMarker(marker)}Failed\n`;
    expect(findStartErrorMarker(stderr)).toEqual(marker);
    expect(findStartErrorMarker('Failed to start: ENOENT')).toBeNull();
  });

  test('carries the guidance of a refused project open', () => {
    const marker = {
      kind: 'project-open-elsewhere',
      message: 'The OpenKnowledge project in /b is already open from /a.',
    } as const;
    expect(findStartErrorMarker(formatStartErrorMarker(marker))).toEqual(marker);
    const elsewhere = { ...marker, holderFolder: '/a' };
    const output = formatStartErrorMarker(elsewhere);
    expect.soft(findStartErrorMarker(output)).toEqual(elsewhere);
    const released = z.strictObject({
      kind: z.literal('project-open-elsewhere'),
      message: z.string().min(1),
    });
    const records = output.split('\n').filter((line) => line.startsWith('OK_START_ERROR '));
    expect(records).toHaveLength(1);
    expect(released.parse(JSON.parse(records[0].slice('OK_START_ERROR '.length)))).toEqual(marker);
    const refused = {
      kind: 'project-open-refused',
      message: 'OpenKnowledge did not open the folder because /b/.ok is a symbolic link.',
    } as const;
    expect(findStartErrorMarker(formatStartErrorMarker(refused))).toEqual(refused);
    for (const unopenableCause of ['damaged', 'newer-version'] as const) {
      const lasting = { ...refused, unopenableCause };
      expect(findStartErrorMarker(formatStartErrorMarker(lasting))).toEqual(lasting);
    }
    expect(
      findStartErrorMarker('OK_START_ERROR {"kind":"project-open-elsewhere","message":""}\n'),
    ).toBeNull();
  });

  test('a refusal that says why the brain cannot open keeps the record released hosts parse strictly', () => {
    const released = z.strictObject({
      kind: z.literal('project-open-refused'),
      message: z.string().min(1),
    });
    const refused = { kind: 'project-open-refused', message: 'Cannot open this brain' } as const;
    for (const unopenableCause of ['damaged', 'newer-version'] as const) {
      const output = formatStartErrorMarker({ ...refused, unopenableCause });
      const records = output.split('\n').filter((line) => line.startsWith('OK_START_ERROR '));
      expect(records).toHaveLength(1);
      expect(released.parse(JSON.parse(records[0].slice('OK_START_ERROR '.length)))).toEqual(
        refused,
      );
      expect(findStartErrorMarker(`noise\n${output}`)).toEqual({ ...refused, unopenableCause });
    }
  });
});

describe('cloud move refusal', () => {
  const brainUrl = 'https://openknowledge.ai/p/acme/handbook';

  test('a moved brain names its Cloud brain', () => {
    expect(cloudMoveRefusalLines({ state: 'converted', projectUrl: brainUrl })).toEqual([
      'This brain moved to OpenKnowledge Cloud, so it no longer starts as a local brain.',
      `Open it in the cloud: ${brainUrl}`,
    ]);
  });

  test('a brain still moving names its Cloud brain and how to finish or stop the move', () => {
    expect(cloudMoveRefusalLines({ state: 'converting', projectUrl: brainUrl })).toEqual([
      'This brain is being moved to OpenKnowledge Cloud, so it cannot start as a local brain right now.',
      `Cloud brain: ${brainUrl}`,
      'Wait for the move to finish in the OpenKnowledge app, or stop the move there.',
    ]);
  });
});

describe('import progress record', () => {
  test('parses only well-formed records and judges freshness by its last update', () => {
    const raw = JSON.stringify({
      formatVersion: 1,
      pid: 7,
      phase: 'verifying',
      done: 1,
      total: 2,
      startedAt: 0,
      updatedAt: 1_000,
    });
    const record = parseLocalImportProgress(raw);
    expect(record?.phase).toBe('verifying');
    expect(parseLocalImportProgress('{"formatVersion":2}')).toBeNull();
    if (!record) throw new Error('expected a record');
    expect(isLocalImportProgressFresh(record, 50_000)).toBe(true);
    expect(isLocalImportProgressFresh(record, 70_000)).toBe(false);
  });
});
