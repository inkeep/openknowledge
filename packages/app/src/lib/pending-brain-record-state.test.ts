import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from './cloud-creation-window';
import {
  holdsUnacknowledgedWriting,
  NO_PENDING_BRAINS,
  type PendingBrainEvent,
  type PendingBrainIdentity,
  type PendingBrainRecord,
  type PendingBrainServerAnswer,
  pagesMadeDuringPendingSetup,
  pendingBrainHoldsCopy,
  pendingBrainRecordSchema,
  pendingWritingCopyKey,
  routePendingBrain,
  transitionPendingBrains,
} from './pending-brain-record-state';

const roadmap: PendingBrainIdentity = {
  brainId: 'brain-roadmap',
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  alias: 'roadmap',
  name: 'Roadmap',
  description: '',
  createdAt: 1_000,
  audience: 'team',
};

const lab: PendingBrainIdentity = {
  ...roadmap,
  brainId: 'brain-lab',
  alias: 'lab',
  name: 'Lab',
};

const roadmapStored = { ...roadmap, operationId: roadmap.brainId };
const { brainId } = roadmap;

function run(...events: PendingBrainEvent[]): readonly PendingBrainRecord[] {
  return events.reduce(transitionPendingBrains, NO_PENDING_BRAINS);
}

const untouched = run({ kind: 'accepted', brain: roadmap });
const wrote = transitionPendingBrains(untouched, { kind: 'wrote', brainId, at: 5 });
const ready = transitionPendingBrains(wrote, { kind: 'ready', brainId });
const failed = transitionPendingBrains(wrote, { kind: 'failed', brainId, failure: 'setup-failed' });

const at = { workspaceAlias: 'acme', alias: 'roadmap' };
const soon = roadmap.createdAt + 1_000;
const theCreationWindowEnds = roadmap.createdAt + CLOUD_CREATION_SETTLES_WITHIN_MS;
const afterTheCreationWindow = theCreationWindowEnds + 1;

describe('records shared with a tab of the previous build', () => {
  const previousIdentity = {
    brainId: z.string().min(1),
    operationId: z.string().min(1),
    workspaceId: z.string().min(1),
    workspaceAlias: z.string().min(1),
    alias: z.string().min(1),
    name: z.string(),
    createdAt: z.number(),
    audience: z.enum(['team', 'restricted']),
  };
  const previousBuildRecords = z.array(
    z.discriminatedUnion('phase', [
      z.object({
        ...previousIdentity,
        phase: z.literal('accepted'),
        wroteAt: z.number().nullable(),
        pages: z.array(z.string().min(1)).optional(),
      }),
      z.object({
        ...previousIdentity,
        phase: z.literal('ready'),
        wroteAt: z.number().nullable(),
        pages: z.array(z.string().min(1)).optional(),
      }),
      z.object({
        ...previousIdentity,
        phase: z.literal('failed'),
        wroteAt: z.number(),
        failure: z.enum(['setup-failed', 'brain-replaced']),
        carriedTo: z
          .object({
            brainId: previousIdentity.brainId,
            workspaceAlias: previousIdentity.workspaceAlias,
            alias: previousIdentity.alias,
            name: previousIdentity.name,
            deliveredCopies: z.array(z.string().min(1)).optional(),
          })
          .optional(),
      }),
    ]),
  );

  test('the stored records this build writes still parse with the previous build schema', () => {
    const stored = pendingBrainRecordSchema.parse({
      ...lab,
      operationId: 'op-lab',
      phase: 'ready',
      wroteAt: null,
    });
    const written = [
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: soon },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
      { kind: 'carry-failed', brainId: roadmap.brainId, carriedTo: lab },
      {
        kind: 'copy-delivered',
        brainId: roadmap.brainId,
        toBrainId: lab.brainId,
        copyKey: pendingWritingCopyKey({ branch: 'main', documentPath: 'alpha' }),
        renamedTo: 'alpha-1',
      },
    ] as const satisfies readonly PendingBrainEvent[];
    let records: readonly PendingBrainRecord[] = [stored];
    for (const event of written) {
      records = transitionPendingBrains(records, event);
      expect(previousBuildRecords.safeParse(JSON.parse(JSON.stringify(records))).success).toBe(
        true,
      );
    }
  });

  test('a record a previous build wrote keeps its operationId when this build rewrites it', () => {
    const stored = pendingBrainRecordSchema.parse({
      ...roadmap,
      operationId: 'op-roadmap',
      phase: 'accepted',
      wroteAt: null,
    });
    const [rewritten] = transitionPendingBrains([stored], {
      kind: 'wrote',
      brainId: roadmap.brainId,
      at: soon,
    });
    expect(rewritten).toMatchObject({ operationId: 'op-roadmap', wroteAt: soon });
  });
});

describe('the pending Brain record', () => {
  test('starts accepted with no writing, and keeps the time of the first writing only', () => {
    expect(untouched).toEqual([{ ...roadmapStored, phase: 'accepted', wroteAt: null }]);
    expect(transitionPendingBrains(wrote, { kind: 'wrote', brainId, at: 9 })).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: 5 },
    ]);
  });

  test('a repeated acceptance of a recorded Brain changes nothing', () => {
    for (const records of [wrote, failed])
      expect(transitionPendingBrains(records, { kind: 'accepted', brain: roadmap })).toBe(records);
  });

  test('is gone once its writing is synced, which counts only after it is ready', () => {
    const synced = { kind: 'synced', brainId, settledPages: [] } as const;

    expect(transitionPendingBrains(wrote, synced)).toBe(wrote);
    expect(ready).toEqual([{ ...roadmapStored, phase: 'ready', wroteAt: 5 }]);
    expect(transitionPendingBrains(ready, synced)).toEqual([]);
  });

  test('keeps the names of the pages made during setup, following their renames and deletions', () => {
    const made = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'page-made', brainId, documentPath: 'untitled' },
      { kind: 'page-made', brainId, documentPath: 'plan' },
      { kind: 'page-made', brainId, documentPath: 'untitled' },
      {
        kind: 'page-changed',
        brainId,
        fromDocumentPath: 'untitled',
        toDocumentPath: 'Ideas',
      },
      { kind: 'page-changed', brainId, fromDocumentPath: 'plan', toDocumentPath: null },
      { kind: 'page-changed', brainId, fromDocumentPath: 'elsewhere', toDocumentPath: 'x' },
      { kind: 'ready', brainId },
      { kind: 'page-made', brainId, documentPath: 'late' },
    );

    expect(made).toEqual([
      { ...roadmapStored, phase: 'ready', wroteAt: null, pages: ['Ideas', 'late'] },
    ]);
    expect(pagesMadeDuringPendingSetup(made, brainId)).toEqual(['Ideas', 'late']);
    expect(pagesMadeDuringPendingSetup(made, lab.brainId)).toEqual([]);
  });

  test('once ready, stays until every page made during setup is settled, whether or not the server created it', () => {
    const owing = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'page-made', brainId, documentPath: 'untitled' },
      { kind: 'ready', brainId },
    );

    expect(transitionPendingBrains(owing, { kind: 'synced', brainId, settledPages: [] })).toBe(
      owing,
    );
    const madeElsewhere = transitionPendingBrains(owing, {
      kind: 'page-made',
      brainId,
      documentPath: 'second',
    });
    const owed = transitionPendingBrains(madeElsewhere, {
      kind: 'synced',
      brainId,
      settledPages: ['untitled'],
    });
    expect(owed).toEqual([{ ...roadmapStored, phase: 'ready', wroteAt: null, pages: ['second'] }]);
    expect(
      transitionPendingBrains(owed, { kind: 'synced', brainId, settledPages: ['second'] }),
    ).toEqual([]);
  });

  test('a record stored before it kept descriptions and page names reads back with an empty description and no pages', () => {
    const { description: _description, ...older } = roadmapStored;
    const stored = { ...older, phase: 'accepted', wroteAt: null };
    const read = pendingBrainRecordSchema.parse(stored);

    expect(read).toEqual({ ...stored, description: '' });
    expect(pagesMadeDuringPendingSetup([read], brainId)).toEqual([]);
  });

  test('a failed setup keeps a record that holds writing, without the pages made during setup, and drops one that holds none', () => {
    const setupFailed = { kind: 'failed', brainId, failure: 'setup-failed' } as const;
    const withPages = transitionPendingBrains(wrote, {
      kind: 'page-made',
      brainId,
      documentPath: 'untitled',
    });

    expect(transitionPendingBrains(withPages, setupFailed)).toEqual([
      { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' },
    ]);
    expect(transitionPendingBrains(untouched, setupFailed)).toEqual([]);
  });

  test('a failed record stays as it is until it is discarded', () => {
    for (const event of [
      { kind: 'ready', brainId },
      { kind: 'synced', brainId, settledPages: [] },
      { kind: 'wrote', brainId, at: 9 },
      { kind: 'page-made', brainId, documentPath: 'later' },
      { kind: 'failed', brainId, failure: 'brain-replaced' },
    ] as const)
      expect(transitionPendingBrains(failed, event)).toBe(failed);
    expect(transitionPendingBrains(failed, { kind: 'discarded', brainId })).toEqual([]);
  });

  describe('that failed, once its writing is carried to a Brain made again', () => {
    const carriedTo = { brainId: lab.brainId, workspaceAlias: 'acme', alias: 'lab', name: 'Lab' };
    const carryFailed = { kind: 'carry-failed', brainId, carriedTo } as const;
    const remembered = transitionPendingBrains(failed, carryFailed);
    const alpha = pendingWritingCopyKey({ branch: 'main', documentPath: 'alpha' });
    const beta = pendingWritingCopyKey({ branch: 'main', documentPath: 'beta' });
    const arrived = (copyKey: string, renamedTo?: string, toBrainId = lab.brainId) =>
      ({ kind: 'copy-delivered', brainId, toBrainId, copyKey, renamedTo }) as const;

    test('remembers that Brain, which a record still being set up does not', () => {
      expect(remembered).toEqual([
        { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed', carriedTo },
      ]);
      expect(transitionPendingBrains(wrote, carryFailed)).toBe(wrote);
    });

    test('remembers which copies arrived there and under which name, and forgets them when another Brain takes over', () => {
      const delivered = [
        arrived(alpha, 'alpha-1'),
        arrived(alpha, 'alpha-2'),
        arrived(beta),
      ].reduce(transitionPendingBrains, remembered);

      expect(delivered).toEqual([
        {
          ...remembered[0],
          carriedTo: {
            ...carriedTo,
            deliveredCopies: [alpha, beta],
            renamedCopies: { [alpha]: 'alpha-1' },
          },
        },
      ]);
      expect(pendingBrainRecordSchema.parse(JSON.parse(JSON.stringify(delivered[0])))).toEqual(
        delivered[0],
      );
      const other = { ...carriedTo, brainId: 'brain-other', alias: 'other' };
      expect(transitionPendingBrains(delivered, { ...carryFailed, carriedTo: other })).toEqual([
        { ...remembered[0], carriedTo: other },
      ]);
    });

    test('drops a delivery note for a Brain that is no longer the one the writing waits for', () => {
      expect(transitionPendingBrains(remembered, arrived(alpha, 'alpha-1', 'brain-other'))).toBe(
        remembered,
      );
    });
  });

  test('events for one Brain leave the others alone, and an unknown Brain changes nothing', () => {
    const both = transitionPendingBrains(untouched, { kind: 'accepted', brain: lab });
    expect(transitionPendingBrains(both, { kind: 'ready', brainId: 'brain-unknown' })).toBe(both);
    expect(transitionPendingBrains(both, { kind: 'discarded', brainId: lab.brainId })).toEqual(
      untouched,
    );
  });

  test('holds the local copy while the Brain has a pending record, in any phase', () => {
    for (const records of [untouched, ready, failed]) {
      expect(pendingBrainHoldsCopy(records, brainId)).toBe(true);
      expect(pendingBrainHoldsCopy(records, lab.brainId)).toBe(false);
    }
  });

  test('counts writing as unacknowledged while setting up or ready, but not once failed or before any writing', () => {
    expect([untouched, wrote, ready, failed].map(holdsUnacknowledgedWriting)).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });
});

describe('routing a path that has a pending Brain record', () => {
  const failedRecord = { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' };
  const someoneElses = { kind: 'served', brainId: 'brain-someone-else', ready: true } as const;

  test('routes as the server says when no record is at the path, though another workspace has one of that name', () => {
    for (const path of [
      { workspaceAlias: 'acme', alias: 'lab' },
      { workspaceAlias: 'other', alias: at.alias },
    ])
      expect(routePendingBrain(wrote, path, { kind: 'absent' }, soon)).toEqual({
        route: { kind: 'server', displaced: null },
        event: null,
      });
  });

  test.each<{ answer: PendingBrainServerAnswer; when: string; now: number }>([
    { answer: { kind: 'served', brainId, ready: false }, when: 'soon after', now: soon },
    { answer: { kind: 'absent' }, when: 'until the window ends', now: theCreationWindowEnds },
    { answer: { kind: 'unknown' }, when: 'however long', now: afterTheCreationWindow * 1_000 },
  ])(
    'keeps routing to the Brain being set up, and saves nothing, when the server answers $answer.kind $when',
    ({ answer, now }) => {
      for (const records of [wrote, ready])
        expect(routePendingBrain(records, at, answer, now)).toEqual({
          route: { kind: 'pending', record: records[0] },
          event: null,
        });
    },
  );

  test('moves the record to ready when the server serves the same Brain ready', () => {
    const served = { kind: 'served', brainId, ready: true } as const;

    expect(routePendingBrain(wrote, at, served, soon)).toEqual({
      route: { kind: 'pending', record: ready[0] },
      event: { kind: 'ready', brainId },
    });
    expect(routePendingBrain(ready, at, served, soon).event).toBeNull();
  });

  test('fails a Brain the server does not have once the creation window has passed, and offers back the writing it holds', () => {
    const event = { kind: 'failed', brainId, failure: 'setup-failed' };

    for (const records of [wrote, ready])
      expect(routePendingBrain(records, at, { kind: 'absent' }, afterTheCreationWindow)).toEqual({
        route: { kind: 'failed', record: failedRecord },
        event,
      });
    expect(routePendingBrain(untouched, at, { kind: 'absent' }, afterTheCreationWindow)).toEqual({
      route: { kind: 'server', displaced: null },
      event,
    });
  });

  test('gives way to another Brain the server has at the path, and offers back the writing it holds', () => {
    const event = { kind: 'failed', brainId, failure: 'brain-replaced' };

    expect(routePendingBrain(wrote, at, someoneElses, soon)).toEqual({
      route: { kind: 'server', displaced: { ...failedRecord, failure: 'brain-replaced' } },
      event,
    });
    expect(routePendingBrain(untouched, at, someoneElses, soon)).toEqual({
      route: { kind: 'server', displaced: null },
      event,
    });
  });

  test('a failed record offers its writing back at its path, and steps aside for a live Brain there', () => {
    expect(routePendingBrain(failed, at, { kind: 'absent' }, afterTheCreationWindow)).toEqual({
      route: { kind: 'failed', record: failedRecord },
      event: null,
    });
    expect(routePendingBrain(failed, at, someoneElses, soon)).toEqual({
      route: { kind: 'server', displaced: failedRecord },
      event: null,
    });
  });

  test('prefers the Brain still being set up over a failed one at the same path', () => {
    const retried = transitionPendingBrains(failed, {
      kind: 'accepted',
      brain: { ...roadmap, brainId: 'brain-retry' },
    });
    expect(routePendingBrain(retried, at, { kind: 'absent' }, soon).route).toMatchObject({
      kind: 'pending',
      record: { brainId: 'brain-retry' },
    });
  });
});

test('a stored record must say who has access, so creating it again never widens a brain to the whole team', () => {
  const { audience: _, ...withoutAudience } = {
    ...roadmap,
    phase: 'failed',
    wroteAt: 2_000,
    failure: 'setup-failed',
  } as const;
  expect(pendingBrainRecordSchema.safeParse(withoutAudience).success).toBe(false);
  expect(
    pendingBrainRecordSchema.safeParse({ ...withoutAudience, audience: 'restricted' }).success,
  ).toBe(true);
});
