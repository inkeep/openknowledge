import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { createDaemonLogger } from '../logger.ts';
import { BindingSafetyGate } from './binding-safety-gate.ts';
import { persistBindingDisabled, persistBindingReenabled } from './retired-custody.ts';
import { BindingSafetyStore } from './safety-store.ts';

test.for(['writeGeneration', 'deleteHold'] as const)(
  'keeps the durable disabled hold when %s fails busy during re-enable',
  { timeout: 20_000 },
  (contendedMethod, { onTestFinished }) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retired-custody-')));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const stateDir = join(base, 'state');
    const folder = join(base, 'notes');
    mkdirSync(folder);
    mkdirSync(stateDir);
    const file = join(stateDir, 'custody.db');
    const logger = createDaemonLogger('retirement', { level: 'silent' });
    const identity = {
      workspaceId: 'ws-1',
      principalId: 'principal-a',
      serverUrl: 'https://cloud.example/brains/brn_1',
    };

    const inspectGate = () => {
      const custody = CustodyStore.open(file, { logger });
      const store = custody.safetyFor(identity.workspaceId);
      const gate = BindingSafetyGate.load({ store, folder, identity, logger });
      try {
        gate.finishChecking();
        return { holds: gate.holds(), admission: gate.admit('remote-document-send').kind };
      } finally {
        gate.dispose();
        custody.close();
      }
    };

    expect(inspectGate().admission).toBe('permit');
    expect(persistBindingDisabled({ ...identity, stateDir, cause: 'turned-off' }, { logger })).toBe(
      'held',
    );
    expect(inspectGate()).toMatchObject({ holds: ['binding-disabled'], admission: 'refused' });

    const uri = pathToFileURL(file);
    uri.searchParams.set('mode', 'rw');
    const competitor = new DatabaseSync(uri);
    onTestFinished(() => competitor.close());
    const original = BindingSafetyStore.prototype[contendedMethod] as (
      this: BindingSafetyStore,
      ...args: unknown[]
    ) => unknown;
    let sqliteErrCode: unknown;
    const spy = vi
      .spyOn(BindingSafetyStore.prototype, contendedMethod)
      .mockImplementationOnce(function (this: BindingSafetyStore, ...args: unknown[]) {
        competitor.exec('BEGIN IMMEDIATE');
        try {
          return original.apply(this, args);
        } catch (error) {
          if (error instanceof Error && 'errcode' in error) sqliteErrCode = error.errcode;
          throw error;
        } finally {
          if (competitor.isTransaction) competitor.exec('ROLLBACK');
        }
      });

    try {
      expect(() => persistBindingReenabled({ ...identity, stateDir }, { logger })).toThrow();
    } finally {
      spy.mockRestore();
    }

    expect(sqliteErrCode).toBe(5);
    expect(inspectGate()).toMatchObject({ holds: ['binding-disabled'], admission: 'refused' });
    expect(persistBindingReenabled({ ...identity, stateDir }, { logger })).toBe('reenabled');
    expect(inspectGate()).toMatchObject({ holds: [], admission: 'permit' });
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an unreadable state directory is an error, not a folder without custody',
  ({ onTestFinished }) => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retired-custody-')));
    onTestFinished(() => {
      chmodSync(stateDir, 0o700);
      rmSync(stateDir, { recursive: true, force: true });
    });
    const logger = createDaemonLogger('retirement', { level: 'silent' });
    const target = {
      stateDir,
      workspaceId: 'ws-1',
      principalId: 'principal-a',
      serverUrl: 'https://cloud.example/brains/brn_1',
      cause: 'turned-off',
    };
    CustodyStore.open(join(stateDir, 'custody.db'), { logger }).close();

    chmodSync(stateDir, 0o600);
    const denied = expect.objectContaining({ code: 'EACCES' });
    expect(() => persistBindingDisabled(target, { logger })).toThrow(denied);
    expect(() => persistBindingReenabled(target, { logger })).toThrow(denied);

    chmodSync(stateDir, 0o700);
    expect(persistBindingDisabled(target, { logger })).toBe('held');
  },
);
