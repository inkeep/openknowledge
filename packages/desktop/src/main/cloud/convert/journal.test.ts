import { describe, expect, test } from 'vitest';
import { createConversionJournal } from './journal.ts';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

const readable = {
  attemptId: 'attempt-1',
  state: 'converted',
  projectPath: '/work/notes',
  project: {
    kind: 'folder',
    projectDir: '/work/notes',
    contentDir: '/work/notes',
    name: 'Notes',
  },
  projectUrl: `https://cloud.example.com/brains/${BRAIN_ID}`,
  cloudProjectId: BRAIN_ID,
  projectName: 'Notes',
  at: 1,
} as const;

describe('conversion journal', () => {
  test('the strict version 1 entry survives while restart recovers the creation key, exact request and hold', () => {
    let text: string | null = null;
    const open = () =>
      createConversionJournal({
        read: () => text,
        write: (value) => {
          text = value;
        },
      });
    const idempotencyKey = '32612f74-9955-4b21-a50d-9b3505810ae8';
    const request = {
      userId: 'owner',
      localBrainId: 'local-1',
      projectPath: readable.projectPath,
      origin: 'https://cloud.example.com',
      workspaceId: 'ws-1',
      name: 'Notes',
      description: 'A description',
      alias: 'notes',
      audience: 'team',
    } as const;
    const move = {
      owner: { request, idempotencyKey },
      local: 'held',
      upload: { expectedDigest: 'a'.repeat(64) },
    } as const;
    open().upsert({ ...readable, move });
    expect(JSON.parse(text ?? '{}').entries).toEqual([readable]);
    expect(open().list()).toEqual([{ ...readable, move }]);
  });

  test('two attempts at one address retain their own recovery entries', () => {
    let text: string | null = null;
    const journal = createConversionJournal({
      read: () => text,
      write: (value) => {
        text = value;
      },
    });
    const second = { ...readable, attemptId: 'attempt-2', state: 'converting' } as const;
    journal.upsert(readable);
    journal.upsert(second);
    expect(journal.list()).toEqual([readable, second]);
    journal.remove(second.attemptId);
    expect(journal.list()).toEqual([readable]);
  });

  test('a conversion an earlier build recorded under the /projects/ address can still be undone from the /brains/ address', () => {
    let text: string | null = JSON.stringify({
      version: 1,
      entries: [
        {
          attemptId: 'attempt-1',
          state: 'converted',
          projectPath: '/work/notes',
          project: {
            kind: 'folder',
            projectDir: '/work/notes',
            contentDir: '/work/notes',
            name: 'Notes',
          },
          projectUrl: `https://cloud.example.com/projects/${BRAIN_ID}`,
          cloudProjectId: BRAIN_ID,
          projectName: 'Notes',
          at: 1,
        },
      ],
    });
    const journal = createConversionJournal({
      read: () => text,
      write: (next) => {
        text = next;
      },
    });

    expect(journal.list()).toMatchObject([
      { attemptId: 'attempt-1', projectUrl: `https://cloud.example.com/brains/${BRAIN_ID}` },
    ]);
  });

  test('an entry this build cannot read does not hide the others, before or after a write', () => {
    const unreadable = { ...readable, attemptId: 'attempt-2', state: 'paused' };
    let text: string | null = JSON.stringify({ version: 1, entries: [readable, unreadable] });
    const journal = createConversionJournal({
      read: () => text,
      write: (next) => {
        text = next;
      },
    });

    expect(journal.list()).toEqual([readable]);

    const other = {
      ...readable,
      attemptId: 'attempt-3',
      state: 'converting',
      projectUrl: 'https://cloud.example.com/brains/other',
    } as const;
    journal.upsert(other);

    expect(journal.list()).toEqual([readable, other]);
  });

  test('damaged ownership of one move leaves the others recoverable and stays with its own entry', () => {
    const request = {
      userId: 'owner',
      localBrainId: 'local-1',
      projectPath: readable.projectPath,
      origin: 'https://cloud.example.com',
      workspaceId: 'ws-1',
      name: 'Notes',
      description: '',
      alias: 'notes',
      audience: 'team',
    };
    const creating = {
      state: 'creating',
      attemptId: 'attempt-3',
      idempotencyKey: '32612f74-9955-4b21-a50d-9b3505810ae8',
      request,
    };
    const move = { owner: { localBrainId: 'local-1' }, local: 'held', upload: 'uploading' };
    const damaged = { ...readable, attemptId: 'attempt-2', state: 'sealed' };
    const stored = {
      version: 1,
      entries: [readable, damaged, creating],
      clearing: ['attempt-2'],
      accepted: { 'attempt-3': '' },
      moves: { 'attempt-1': move, 'attempt-2': { ...move, local: 'elsewhere' } },
    };
    let text: string | null = JSON.stringify(stored);
    const journal = createConversionJournal({
      read: () => text,
      write: (next) => {
        text = next;
      },
    });

    expect(journal.list()).toEqual([{ ...readable, move }]);
    expect(journal.pendingCreates()).toEqual([]);
    journal.remove('attempt-1');
    expect(journal.list()).toEqual([]);
    expect(JSON.parse(text ?? '{}')).toEqual({
      ...stored,
      entries: [damaged, creating],
      moves: { 'attempt-2': stored.moves['attempt-2'] },
    });
  });

  test('malformed create keys never reach a retry or hide other entries', () => {
    const pending = {
      state: 'creating',
      attemptId: 'attempt-2',
      idempotencyKey: '32612f74-9955-4b21-a50d-9b3505810ae8',
      request: {
        userId: 'owner',
        localBrainId: 'local',
        projectPath: '/work/notes',
        origin: 'https://cloud.example.com',
        workspaceId: 'ws-1',
        name: 'Notes',
        description: '',
        alias: 'notes',
        audience: 'team',
      },
    };
    const journal = createConversionJournal({
      read: () =>
        JSON.stringify({
          version: 1,
          entries: [
            readable,
            pending,
            { ...pending, idempotencyKey: 'a'.repeat(201) },
            { ...pending, idempotencyKey: 'malformed' },
          ],
        }),
      write: () => {},
    });

    expect(journal.pendingCreates()).toEqual([pending]);
    expect(journal.list()).toEqual([readable]);
  });

  test('a journal of another version cannot be mistaken for an empty one', () => {
    const journal = createConversionJournal({
      read: () => JSON.stringify({ version: 2, entries: [readable] }),
      write: () => {},
    });

    expect(() => journal.list()).toThrow();
    expect(() => journal.upsert(readable)).toThrow();
  });
});
