import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { CloudBrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { isNewAccount, NEW_ACCOUNT_WINDOW_MS, signInLanding } from './sign-in-landing';

const NOTES: LocalListedBrain = {
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  name: 'Notes',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Users/ada/Documents/Notes',
  availability: { kind: 'available' },
};

const SYNCED_FOLDER_NEEDS_SIGN_IN: ThisMacArrival = {
  kind: 'folder-needs-sign-in',
  folder: '/Users/ada/Atlas',
  brain: CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: 'https://cloud.example',
    id: '0195ca00-0000-7000-8000-000000000001',
    brainId: '0195ca00-0000-7000-8000-000000000001',
  }),
};

describe('where a window goes after a sign-in that started on This Mac', () => {
  const existingAccount = async () => false;
  const newAccount = async () => true;

  test('with no brains on this computer it goes where a new window opens', async () => {
    expect(await signInLanding([], undefined, false, existingAccount)).toEqual({
      kind: 'where-a-new-window-opens',
    });
  });

  test('with brains on this computer it stays where it was', async () => {
    expect(await signInLanding([NOTES], undefined, false, existingAccount)).toEqual({
      kind: 'stay',
    });
  });

  test("before this computer's list has answered it stays where it was", async () => {
    expect(await signInLanding(undefined, undefined, false, existingAccount)).toEqual({
      kind: 'stay',
    });
  });

  test('a new account with no workspace goes to workspace setup, with or without brains on this computer', async () => {
    for (const listed of [[], [NOTES], undefined]) {
      expect(await signInLanding(listed, undefined, false, newAccount)).toEqual({
        kind: 'workspace-setup',
      });
    }
  });

  test("a sign-in asked for by the notice for a synced folder goes to that folder's Cloud brain, even for a new account", async () => {
    for (const listed of [[], [NOTES], undefined]) {
      for (const account of [existingAccount, newAccount]) {
        expect(await signInLanding(listed, SYNCED_FOLDER_NEEDS_SIGN_IN, false, account)).toEqual({
          kind: 'cloud-brain',
          brain: SYNCED_FOLDER_NEEDS_SIGN_IN.brain,
        });
      }
    }
  });

  test('a notice that asks for no sign-in does not keep the window', async () => {
    expect(
      await signInLanding(
        [],
        { kind: 'folder-not-a-brain', folder: '/Users/ada/Atlas' },
        false,
        existingAccount,
      ),
    ).toEqual({ kind: 'where-a-new-window-opens' });
  });

  test('a sign-in from a Cloud brain known only by its identity stays there, so the brain opens, even for a new account', async () => {
    for (const account of [existingAccount, newAccount]) {
      expect(await signInLanding([], undefined, true, account)).toEqual({ kind: 'stay' });
    }
  });
});

describe('which accounts count as new', () => {
  const CREATED = '2026-12-18T10:00:00.000Z';
  const createdAt = Date.parse(CREATED);

  test('an account made moments ago counts', () => {
    expect(isNewAccount(CREATED, createdAt + 5_000)).toBe(true);
  });

  test('an account older than the window does not count', () => {
    expect(isNewAccount(CREATED, createdAt + NEW_ACCOUNT_WINDOW_MS + 1)).toBe(false);
  });

  test("a computer clock running behind the server's still counts a new account", () => {
    expect(isNewAccount(CREATED, createdAt - 60_000)).toBe(true);
  });
});
