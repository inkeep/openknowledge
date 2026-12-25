import { describe, expect, test } from 'vitest';
import { gitFenceSession } from './own-entry-sessions.ts';
import { askingSession, isRestoreSession, restoreSession } from './restore-session.ts';

describe('restore sessions', () => {
  test('every restore gets a session of its own that reads as a restore', () => {
    expect(isRestoreSession(restoreSession('run:with:colons'))).toBe(true);
    expect(isRestoreSession(restoreSession())).toBe(true);
    expect(restoreSession('run-1')).not.toBe(restoreSession('run-1'));
    expect(isRestoreSession(gitFenceSession('binding-1'))).toBe(false);
    expect(isRestoreSession('run-1')).toBe(false);
  });

  test('a restore names the session that asked for it', () => {
    expect(askingSession(restoreSession('run:with:colons'))).toBe('run:with:colons');
    expect(askingSession('run:with:colons')).toBe('run:with:colons');
    const unasked = restoreSession();
    expect(askingSession(unasked)).toBe(unasked);
  });
});
