import { describe, expect, test } from 'vitest';
import { createConversionJournal } from './journal.ts';
import type { ConvertDestinationRequest } from './move-request.ts';

const WANTED: ConvertDestinationRequest = {
  userId: 'owner-1',
  localBrainId: 'local-1',
  audience: 'restricted',
  projectPath: '/work/notes',
  origin: 'https://cloud.example',
  workspaceId: 'ws-1',
  name: 'Team notes',
  description: 'Bird counts from the north ridge',
  alias: 'team-notes',
};

const CHANGES = {
  'another local brain at the same folder': { localBrainId: 'local-2' },
  'another audience': { audience: 'team' },
  'another account': { userId: 'owner-2' },
  'another folder': { projectPath: '/work/other' },
  'another server': { origin: 'https://elsewhere.example' },
  'another workspace': { workspaceId: 'ws-2' },
  'another address': { alias: 'other-notes' },
  'another name': { name: 'Renamed notes' },
  'another description': { description: '' },
} satisfies Record<string, Partial<ConvertDestinationRequest>>;

const first = {
  state: 'creating',
  request: WANTED,
  attemptId: 'attempt-1',
  idempotencyKey: '32612f74-9955-4b21-a50d-9b3505810ae8',
} as const;
const retry = {
  ...first,
  attemptId: 'attempt-2',
  idempotencyKey: '22612f74-9955-4b21-a50d-9b3505810ae8',
};

function journal() {
  let text: string | null = null;
  return createConversionJournal({
    read: () => text,
    write: (next) => {
      text = next;
    },
  });
}

describe('retrying a Cloud brain creation', () => {
  test('a new move saves the creation request and key before dispatch', () => {
    const moves = journal();
    moves.beginCreate(first);
    expect(moves.pendingCreates()).toEqual([first]);
  });

  test('the identical request resumes the exact operation after acceptance', () => {
    const moves = journal();
    moves.beginCreate(first);
    moves.accepted(first.attemptId, 'brain-1');
    const replay = moves.beginCreate(retry);
    expect(replay).toMatchObject({
      idempotencyKey: first.idempotencyKey,
      cloudProjectId: 'brain-1',
    });
    expect(moves.pendingCreates()).toEqual([replay]);
  });

  test.each(Object.entries(CHANGES))(
    'a request for %s leaves the original move intact',
    (_, change) => {
      const moves = journal();
      moves.beginCreate(first);
      const next = { ...retry, request: { ...WANTED, ...change } };
      moves.beginCreate(next);
      expect(moves.pendingCreates()).toEqual([first, next]);
    },
  );

  test('a damaged acceptance holds only its exact request while another move can start', () => {
    let text = JSON.stringify({
      version: 1,
      entries: [first],
      accepted: { [first.attemptId]: '' },
    });
    const moves = createConversionJournal({
      read: () => text,
      write: (next) => {
        text = next;
      },
    });
    expect(() => moves.beginCreate(retry)).toThrow();
    const other = { ...retry, request: { ...WANTED, workspaceId: 'ws-2' } };
    expect(moves.beginCreate(other)).toEqual(other);
    expect(() => moves.beginCreate(retry)).toThrow();
    expect(JSON.parse(text).accepted).toEqual({ [first.attemptId]: '' });
  });

  test('a replay cannot replace the original Cloud brain ID', () => {
    const moves = journal();
    moves.beginCreate(first);
    moves.accepted(first.attemptId, 'brain-1');
    const replay = moves.beginCreate(retry);
    expect(() => moves.accepted(replay.attemptId, 'brain-2')).toThrow();
    expect(moves.pendingCreates()).toMatchObject([{ cloudProjectId: 'brain-1' }]);
  });
});
