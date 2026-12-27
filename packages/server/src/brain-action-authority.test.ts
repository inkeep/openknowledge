import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api/brain-action-denied';
import { expect, test } from 'vitest';
import { DocumentClosingError } from './agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type BrainPermissionAccess,
  type DocumentActionAccess,
  holdBrainAction,
  recordBrainActionAuthority,
  withActionRenewal,
  withAssetRenameCompensation,
  withBrainActionScope,
  withSkillCopySync,
} from './brain-action-authority.ts';
import { declaredActionAccess, ENTRY_ACTIONS } from './entry-actions.ts';
import { publicBrainActions } from './public-brain-actions.ts';

const unscopedCompletions = {
  withAssetRenameCompensation,
  withSkillCopySync,
};

test.each(Object.entries(unscopedCompletions))(
  '%s cannot unscope sibling or subsequent request work',
  async (_name, unscoped) => {
    const access = { require: async () => ({ assertCurrent() {} }) };
    await withBrainActionScope(access, async () => {
      await unscoped(async () => {
        await Promise.resolve();
        expect(() => assertBrainMutationAuthority(undefined)).not.toThrow();
      });
      expect(() => assertBrainMutationAuthority(undefined)).toThrow('missing action authority');
    });
    expect(() => assertBrainMutationAuthority(undefined)).not.toThrow();
  },
);

test('a document-only request binds the persistence mutation guard', async () => {
  const authority = { documentId: 'file', assertCurrent() {} };
  const access = {
    assertRequestCurrent() {},
    requireDocument: async () => authority,
  } satisfies DocumentActionAccess;
  await withBrainActionScope(access, async () => {
    expect(() => assertBrainMutationAuthority(undefined)).toThrow('missing action authority');
    expect(() => assertBrainMutationAuthority(authority)).not.toThrow();
  });
});

test('a document-closing error raised outside the acquired authority is not its recorded refusal', () => {
  let refusing = false;
  const own = new DocumentClosingError('notes/plan');
  const recorded = recordBrainActionAuthority({
    assertCurrent() {
      if (refusing) throw own;
    },
  });
  const fromPersistence = new DocumentClosingError('notes/plan');
  expect(recorded.isRefusal(fromPersistence)).toBe(false);
  refusing = true;
  expect(() => recorded.authority?.assertCurrent()).toThrow(own);
  expect(recorded.isRefusal(own)).toBe(true);
  expect(recorded.isRefusal(fromPersistence)).toBe(false);
});

async function heldEdit(
  refusals: readonly (BrainActionDeniedError['reason'] | undefined)[],
  shape: (access: BrainPermissionAccess) => BrainPermissionAccess = (access) => access,
) {
  let acquired = 0;
  const access = shape({
    require: async () => {
      const reason = refusals[acquired];
      acquired += 1;
      return {
        assertCurrent() {
          if (reason !== undefined) throw new BrainActionDeniedError(reason);
        },
      };
    },
  });
  const authority = await holdBrainAction(declaredActionAccess(access, ENTRY_ACTIONS.execCommand));
  const landed: string[] = [];
  const write = () =>
    withActionRenewal(authority, async () => {
      authority?.assertCurrent();
      landed.push('write');
    });
  return { write, landed };
}

test.each([
  ['stale', 'internal', undefined],
  ['superseded', 'internal', undefined],
  ['stale', 'public', publicBrainActions],
  ['superseded', 'public', publicBrainActions],
] as const)(
  'a write refused because the held %s decision lapsed lands once under a new decision (%s access)',
  async (reason, _shape, shape) => {
    const { write, landed } = await heldEdit([reason, undefined], shape);
    await write();
    expect(landed).toEqual(['write']);
  },
);

test.each(['permission', 'credential'] as const)(
  'a write refused for %s stays refused, whatever a new decision would say',
  async (reason) => {
    const { write, landed } = await heldEdit([reason, undefined]);
    await expect(write()).rejects.toMatchObject({ reason });
    expect(landed).toEqual([]);
  },
);

test('a write whose new decision lapses too is refused', async () => {
  const { write, landed } = await heldEdit(['stale', 'superseded', undefined]);
  await expect(write()).rejects.toMatchObject({ reason: 'superseded' });
  expect(landed).toEqual([]);
});

test('a write that failed for another reason does not run again', async () => {
  const authority = await holdBrainAction(
    declaredActionAccess(
      { require: async () => ({ assertCurrent() {} }) },
      ENTRY_ACTIONS.execCommand,
    ),
  );
  const full = new Error('database or disk is full');
  let runs = 0;
  await expect(
    withActionRenewal(authority, async () => {
      runs += 1;
      throw full;
    }),
  ).rejects.toBe(full);
  expect(runs).toBe(1);
});
