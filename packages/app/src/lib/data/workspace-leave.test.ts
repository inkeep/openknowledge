import {
  refusalData,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import type { ServerReadOrder } from './query-client';
import {
  classifyLeave,
  classifyLeaveRefusal,
  followLeaveStanding,
  type LeaveDialog,
  outstandingLeave,
} from './workspace-leave';

describe('classifyLeave', () => {
  const capabilities = {
    ...workspaceCapabilities(workspaceCapabilityInputs()).capabilities,
    leave: { allowed: false, reasons: ['last_brain_owner'] },
  };
  test('uses exactly the caller as the sole Owner from the brain list', () => {
    const owner = (userId: string) => ({
      id: userId,
      name: userId,
      image: null,
      email: `${userId}@example.test`,
    });
    expect(
      classifyLeave(capabilities, 'caller', [
        { id: 'alone', name: 'Alone', owners: [owner('caller')], status: 'ready' },
        {
          id: 'shared',
          name: 'Shared',
          owners: [owner('caller'), owner('other')],
          status: 'ready',
        },
        { id: 'other', name: 'Other', owners: [owner('other')], status: 'ready' },
        { id: 'empty', name: 'Empty', owners: [], status: 'ready' },
      ]),
    ).toMatchObject({ kind: 'last-brain-owner', brains: [{ brainId: 'alone', name: 'Alone' }] });
  });
  test('a brain being set up holds up only the person who created it, before a new Owner is chosen for a brain and after one is for the workspace', () => {
    const allowing = { ...capabilities, leave: { allowed: true, reasons: [] } };
    const settingUp = (userId: string) => [
      {
        id: 'new',
        name: 'New',
        owners: [{ id: userId, name: userId, image: null, email: `${userId}@example.test` }],
        status: 'pending' as const,
      },
    ];
    const lastOwner = { ...capabilities, leave: { allowed: false, reasons: ['last_owner'] } };
    expect(classifyLeave(lastOwner, 'caller', settingUp('caller'))).toEqual({ kind: 'last-owner' });
    for (const listed of [allowing, capabilities])
      expect(classifyLeave(listed, 'caller', settingUp('caller'))).toEqual({
        kind: 'brain-setting-up',
      });
    expect(classifyLeave(allowing, 'caller', settingUp('other'))).toEqual({ kind: 'allowed' });
  });
  test('reads allowed, last owner and unknown leave reasons', () => {
    expect(
      classifyLeave({ ...capabilities, leave: { allowed: true, reasons: [] } }, 'caller', []),
    ).toEqual({ kind: 'allowed' });
    expect(
      classifyLeave(
        { ...capabilities, leave: { allowed: false, reasons: ['last_owner'] } },
        'caller',
        [],
      ),
    ).toEqual({ kind: 'last-owner' });
    expect(
      classifyLeave(
        { ...capabilities, leave: { allowed: false, reasons: ['new_reason'] } },
        'caller',
        [],
      ),
    ).toEqual({ kind: 'unspecified' });
  });
  test('keeps the brains named by a 409 for brains absent from the list', () => {
    expect(
      classifyLeaveRefusal(
        refusalData({
          reason: 'last_brain_owner',
          brains: [{ brainId: 'suspended', name: 'Suspended' }],
        }),
      ),
    ).toMatchObject({
      kind: 'last-brain-owner',
      brains: [{ brainId: 'suspended', name: 'Suspended' }],
    });
  });
});

describe('followLeaveStanding', () => {
  const lastOwner = { kind: 'last-owner' } as const;
  const handbook = {
    kind: 'last-brain-owner',
    brains: [{ brainId: 'prj_handbook', name: 'Handbook' }],
  } as const;

  test('a dialog opens as the confirmation when you may leave and as the refusal when you may not', () => {
    expect(followLeaveStanding(null, { kind: 'allowed' })).toEqual({ kind: 'confirm' });
    expect(followLeaveStanding(null, lastOwner)).toEqual({ kind: 'refusal', refusal: lastOwner });
  });

  test('a refusal stays a refusal when leaving becomes allowed, so only Continue to leave moves on', () => {
    const refusal: LeaveDialog = { kind: 'refusal', refusal: lastOwner };
    expect(followLeaveStanding(refusal, { kind: 'allowed' })).toBe(refusal);
  });

  test('a confirmation turns into the refusal as soon as leaving is refused', () => {
    expect(followLeaveStanding({ kind: 'confirm' }, handbook)).toEqual({
      kind: 'refusal',
      refusal: handbook,
    });
  });

  test('an unchanged refusal keeps its dialog, and a changed one replaces it', () => {
    const refusal: LeaveDialog = { kind: 'refusal', refusal: handbook };
    expect(
      followLeaveStanding(refusal, {
        kind: 'last-brain-owner',
        brains: [{ brainId: 'prj_handbook', name: 'Handbook' }],
      }),
    ).toBe(refusal);
    expect(followLeaveStanding(refusal, lastOwner)).toEqual({
      kind: 'refusal',
      refusal: lastOwner,
    });
  });
});

describe('outstandingLeave', () => {
  const caller = 'caller';
  const owner = (userId: string) => ({
    id: userId,
    name: userId,
    image: null,
    email: `${userId}@example.test`,
  });
  const refusing = {
    ...workspaceCapabilities(workspaceCapabilityInputs()).capabilities,
    leave: { allowed: false, reasons: ['last_brain_owner'] },
  };
  const allowing = { ...refusing, leave: { allowed: true, reasons: [] } };
  const handbook = { brainId: 'handbook', name: 'Handbook' };
  const listing = (name: string, owners: readonly string[]) => [
    { id: 'handbook', name, owners: owners.map(owner), status: 'ready' as const },
  ];
  const order = (landed: number) => landed as ServerReadOrder;
  const handedOver = (at: number) =>
    ({
      kind: 'handed-over',
      resolved: [{ ...handbook, at: order(at) }],
      granted: [handbook],
    }) as const;
  const refusedFor = (at: number) =>
    ({
      kind: 'refused',
      refusal: { kind: 'last-brain-owner', brains: [handbook] },
      at: order(at),
    }) as const;
  const outstanding = (
    listed: ReturnType<typeof listing>,
    brainsReadAt: number,
    events: Parameters<typeof outstandingLeave>[0]['events'],
  ) =>
    outstandingLeave({
      capabilities: refusing,
      accountId: caller,
      listed,
      reads: { workspace: order(1), brains: order(brainsReadAt) },
      events,
    });

  test('a brain handed over stays settled while the list has not been read since', () => {
    expect(outstanding(listing('Handbook', [caller]), 1, [handedOver(2)])).toEqual({
      kind: 'last-brain-owner',
      brains: [],
    });
  });

  test('renaming a brain in the cache without reading the list does not bring its picker back', () => {
    expect(outstanding(listing('Playbook', [caller]), 1, [handedOver(2)])).toEqual({
      kind: 'last-brain-owner',
      brains: [],
    });
  });

  test('a list read after the handover decides, also when it answers what the earlier read did', () => {
    expect(outstanding(listing('Handbook', [caller]), 3, [handedOver(2)])).toMatchObject({
      kind: 'last-brain-owner',
      brains: [handbook],
    });
  });

  test('each handover is held against the list by its own moment, not by when the attempt stopped', () => {
    const roadmap = { brainId: 'roadmap', name: 'Roadmap' };
    const listed = [
      ...listing('Handbook', [caller]),
      { id: 'roadmap', name: 'Roadmap', owners: [owner(caller)], status: 'ready' as const },
    ];
    expect(
      outstanding(listed, 3, [
        {
          kind: 'handed-over',
          resolved: [
            { ...handbook, at: order(2) },
            { ...roadmap, at: order(4) },
          ],
          granted: [handbook, roadmap],
        },
      ]),
    ).toMatchObject({ kind: 'last-brain-owner', brains: [handbook] });
  });

  test.each([
    { brainsReadAt: 2, standing: { kind: 'last-brain-owner', brains: [handbook] } },
    { brainsReadAt: 1, standing: { kind: 'allowed' } },
  ])(
    'a workspace read as free to leave gives way to a brain list read after it: $standing.kind',
    ({ brainsReadAt, standing }) => {
      expect(
        outstandingLeave({
          capabilities: allowing,
          accountId: caller,
          listed: listing('Handbook', [caller]),
          reads: { workspace: order(1), brains: order(brainsReadAt) },
          events: [],
        }),
      ).toEqual(standing);
    },
  );

  test('a refusal that names a brain outlasts a list that was read before it', () => {
    expect(outstanding(listing('Handbook', [caller, 'olu']), 1, [refusedFor(2)])).toEqual({
      kind: 'last-brain-owner',
      brains: [handbook],
    });
  });

  test('a list read after the refusal decides the brains it lists, also when it answers what the earlier read did', () => {
    expect(outstanding(listing('Handbook', [caller, 'olu']), 3, [refusedFor(2)])).toEqual({
      kind: 'last-brain-owner',
      brains: [],
    });
  });

  test('a refusal outlasts a workspace row that was read before it', () => {
    expect(
      outstandingLeave({
        capabilities: allowing,
        accountId: caller,
        listed: undefined,
        reads: { workspace: order(1), brains: undefined },
        events: [{ kind: 'refused', refusal: { kind: 'last-owner' }, at: order(2) }],
      }),
    ).toEqual({ kind: 'last-owner' });
  });

  test('a workspace row read after the refusal decides, also when it answers what the earlier read did', () => {
    expect(
      outstandingLeave({
        capabilities: allowing,
        accountId: caller,
        listed: undefined,
        reads: { workspace: order(3), brains: undefined },
        events: [{ kind: 'refused', refusal: { kind: 'last-owner' }, at: order(2) }],
      }),
    ).toEqual({ kind: 'allowed' });
  });
});
