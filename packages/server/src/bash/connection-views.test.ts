import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { DUPLICATE_WINDOW_MS } from '../storage/providers.ts';
import {
  asLimit,
  basesWithWhatWasShown,
  ConnectionViews,
  countAsRead,
  recalling,
} from './connection-views.ts';

describe('ConnectionViews', () => {
  test('a connection keeps the version it saw for the window, then forgets it', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);

    now += DUPLICATE_WINDOW_MS - 1;
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 3,
    });
    expect(views.lastSeen('conn-b', storedDocumentPath('plan.md'))).toBeUndefined();

    now += 1;
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toBeUndefined();
  });

  test('a later view of the same document replaces the earlier one', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 7 } },
    ]);

    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 7,
    });
  });

  test.each([
    {
      read: 'a newer page searched before anything was shown',
      notes: [{ seq: 5, unshown: true }, { seq: 3 }],
      known: { seq: 5, shownThrough: 3 },
    },
    {
      read: 'a newer page shown less far',
      notes: [{ seq: 5, shownThrough: 2 }, { seq: 3 }],
      known: { seq: 5, shownThrough: 3 },
    },
    {
      read: 'the same page shown in part and in full',
      notes: [{ seq: 5, shownThrough: 2 }, { seq: 5 }],
      known: { seq: 5 },
    },
    {
      read: 'two pages shown in part',
      notes: [
        { seq: 5, shownThrough: 4 },
        { seq: 7, shownThrough: 2 },
      ],
      known: { seq: 7, shownThrough: 4 },
    },
    {
      read: 'the same page searched and shown',
      notes: [{ seq: 5, unshown: true }, { seq: 5 }],
      known: { seq: 5 },
    },
    {
      read: 'two versions only searched, of which the older one counts as shown',
      notes: [
        { seq: 5, unshown: true },
        { seq: 3, unshown: true },
      ],
      known: { seq: 5, shownThrough: 3, unshown: true },
    },
    {
      read: 'an older page only searched',
      notes: [{ seq: 7 }, { seq: 5, unshown: true }],
      known: { seq: 7 },
    },
  ])(
    'the newest version and the most that was shown count, in whatever order the notes come: $read',
    ({ notes, known }) => {
      const plan = storedDocumentPath('plan.md');
      for (const inOrder of [notes, notes.toReversed()]) {
        const views = new ConnectionViews(() => 0);
        for (const note of inOrder)
          views.remember('conn-a', [{ documentPath: plan, version: { epoch: 'e1', ...note } }]);
        expect(views.lastSeen('conn-a', plan)).toEqual({ epoch: 'e1', ...known });
      }
    },
  );

  test.each(['before', 'after'])(
    'a page searched in silence counts as read as far as the search saw it, also when a refused command read a newer version %s the answer',
    (order) => {
      const plan = storedDocumentPath('plan.md');
      const views = new ConnectionViews(() => 0);
      const searched = { documentPath: plan, version: { epoch: 'e1', seq: 1, unshown: true } };
      views.remember('conn-a', [asLimit(searched)]);
      expect(views.lastSeen('conn-a', plan)).toBeUndefined();

      const steps = [
        () => countAsRead({ id: 'conn-a', views }, [searched], []),
        () =>
          views.remember('conn-a', [
            asLimit({ documentPath: plan, version: { epoch: 'e1', seq: 2 } }),
          ]),
      ];
      for (const step of order === 'after' ? steps : steps.toReversed()) step();

      expect(views.lastSeen('conn-a', plan)).toEqual({ epoch: 'e1', seq: 1, unshown: true });
    },
  );

  test('an older version printed again is what the tool has read once its newer print has expired', () => {
    const plan = storedDocumentPath('plan.md');
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    const read = (seq: number) => ({ documentPath: plan, version: { epoch: 'e1', seq } });
    views.remember('conn-a', [read(2)]);
    now += DUPLICATE_WINDOW_MS - 1;
    views.remember('conn-a', [asLimit(read(2))]);
    now += 1;

    views.remember('conn-a', [read(1)]);

    expect(views.lastSeen('conn-a', plan)).toEqual({ epoch: 'e1', seq: 1 });
  });

  test('a version that a search gave the tool keeps its limit while a refused command still holds the note', () => {
    const plan = storedDocumentPath('plan.md');
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    const searched = {
      documentPath: plan,
      version: { epoch: 'e1', seq: 2, shownThrough: 1 },
    };
    views.remember('conn-a', [searched]);
    now += DUPLICATE_WINDOW_MS - 1;
    views.remember('conn-a', [asLimit(searched)]);
    now += 1;
    expect(views.lastSeen('conn-a', plan)).toBeUndefined();

    const named = new Map([['plan.md', { epoch: 'e1', seq: 2 }]]);

    expect(basesWithWhatWasShown({ id: 'conn-a', views }, named)).toEqual(
      new Map([['plan.md', searched.version]]),
    );
  });

  test.each([
    {
      note: { seq: 3, unshown: true },
      named: { seq: 3, shownThrough: 1 },
      known: { seq: 3, shownThrough: 1 },
    },
    { note: { seq: 4, unshown: true }, named: { seq: 3 }, known: { seq: 3 } },
    { note: { seq: 4, unshown: true }, named: { seq: 4 }, known: { seq: 4, unshown: true } },
    {
      note: { seq: 4, shownThrough: 1, unshown: true },
      named: { seq: 1 },
      known: { seq: 1 },
    },
    {
      note: { seq: 4, shownThrough: 1, unshown: true },
      named: { seq: 3 },
      known: { seq: 3, shownThrough: 1, unshown: true },
    },
    {
      note: { seq: 4, shownThrough: 1, unshown: true },
      named: { seq: 4 },
      known: { seq: 4, shownThrough: 1, unshown: true },
    },
    { note: { seq: 3 }, named: { seq: 3, shownThrough: 1 }, known: { seq: 3 } },
    {
      note: { seq: 4, shownThrough: 1 },
      named: { seq: 3 },
      known: { seq: 3, shownThrough: 1 },
    },
  ])(
    'a note that records nothing shown leaves an earlier named version as it is, and otherwise the note decides: $note, $named',
    ({ note, named, known }) => {
      const views = new ConnectionViews(() => 1_000);
      const documentPath = storedDocumentPath('plan.md');
      views.remember('conn-a', [{ documentPath, version: { epoch: 'e1', ...note } }]);
      const connection = { id: 'conn-a', views };

      const base = new Map([['plan.md', { epoch: 'e1', ...named }]]);
      expect(basesWithWhatWasShown(connection, base).get('plan.md')).toEqual({
        epoch: 'e1',
        ...known,
      });
    },
  );

  test.each([false, true])(
    'commands that were refused put no limit on the version they read and take none from an older one (which a search gave the tool and has expired: %s)',
    (wasSearched) => {
      const plan = storedDocumentPath('plan.md');
      let now = 1_000;
      const views = new ConnectionViews(() => now);
      const read = (seq: number) => ({ documentPath: plan, version: { epoch: 'e1', seq } });
      const searched = {
        documentPath: plan,
        version: { epoch: 'e1', seq: 1, shownThrough: 0 },
      };
      if (wasSearched) views.remember('conn-a', [searched]);
      now += DUPLICATE_WINDOW_MS - 1;
      views.remember('conn-a', [asLimit(read(1))]);
      now += 1;
      views.remember('conn-a', [asLimit(read(2))]);

      const baseOf = (seq: number) =>
        basesWithWhatWasShown(
          { id: 'conn-a', views },
          new Map([['plan.md', { epoch: 'e1', seq }]]),
        ).get('plan.md');

      expect(baseOf(2)).toEqual({ epoch: 'e1', seq: 2 });
      expect(baseOf(1)).toEqual(wasSearched ? searched.version : { epoch: 'e1', seq: 1 });
    },
  );

  test('an older view remembered last keeps the newer version, a new epoch replaces it', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 7 } },
    ]);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 7,
    });

    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e2', seq: 1 } },
    ]);
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e2',
      seq: 1,
    });
  });

  test('one call records every versioned document and expires other connections', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-b', [
      { documentPath: storedDocumentPath('old.md'), version: { epoch: 'e1', seq: 1 } },
    ]);

    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
      { documentPath: storedDocumentPath('notes.md'), version: { epoch: 'e2', seq: 9 } },
      { documentPath: storedDocumentPath('unversioned.md'), version: undefined },
    ]);

    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 3,
    });
    expect(views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toEqual({
      epoch: 'e2',
      seq: 9,
    });
    expect(views.lastSeen('conn-a', storedDocumentPath('unversioned.md'))).toBeUndefined();
    now -= DUPLICATE_WINDOW_MS;
    expect(views.lastSeen('conn-b', storedDocumentPath('old.md'))).toBeUndefined();
  });

  test('a connection lists exactly the views a walk over every page would find, without walking pages', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('expired.md'), version: { epoch: 'e1', seq: 1 } },
    ]);
    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
      { documentPath: storedDocumentPath('notes/deep.md'), version: { epoch: 'e2', seq: 9 } },
    ]);
    views.remember('conn-b', [
      { documentPath: storedDocumentPath('other.md'), version: { epoch: 'e1', seq: 2 } },
    ]);
    const pages = ['plan.md', 'notes/deep.md', 'expired.md', 'other.md', 'unseen.md'].map(
      storedDocumentPath,
    );
    const walked = pages.flatMap((documentPath) => {
      const version = views.lastSeen('conn-a', documentPath);
      return version === undefined ? [] : [{ documentPath, version }];
    });

    expect(views.seenBy('conn-a')).toEqual(expect.arrayContaining(walked));
    expect(views.seenBy('conn-a')).toHaveLength(walked.length);
    expect(views.seenBy('conn-none')).toEqual([]);
  });
});

function page(name: string, seq = 1, epoch = 'e1') {
  return { documentPath: storedDocumentPath(name), version: { epoch, seq } };
}

test.each([
  { agents: 64, people: 1 },
  { agents: 1000, people: 50 },
])(
  '$agents agents of $people people all keep their read until they rewrite',
  ({ agents, people }) => {
    let now = 0;
    const views = new ConnectionViews(() => now);
    const reads = Array.from({ length: agents }, (_, i) => ({
      view: views.forMember(`person-${i % people}`),
      session: `session-${i}`,
      read: page(`notes/plan-${i}.md`),
    }));
    for (const { view, session, read } of reads) {
      now += 30;
      view.remember(session, [read]);
    }
    now += 30_000;
    const kept = reads.filter(({ view, session, read }) =>
      view.lastSeen(session, read.documentPath),
    );
    expect(kept).toHaveLength(agents);
  },
);

test('rotating session IDs keeps the latest that fit and re-admits a late reply within that limit', () => {
  const views = new ConnectionViews(() => 1, { memberBytes: 2332 });
  const read = page('plan.md');
  const retained = () => ['0', '1', '2', '3'].filter((id) => views.lastSeen(id, read.documentPath));
  for (const id of ['0', '1', '2']) views.remember(id, [read]);
  expect(retained()).toEqual(['0', '1', '2']);
  views.remember('0', [read]);
  views.remember('3', [read]);
  expect(retained()).toEqual(['0', '2', '3']);

  views.remember('1', [page('plan.md', 2)]);
  expect(views.lastSeen('1', read.documentPath)).toEqual({ epoch: 'e1', seq: 2 });
  expect(retained()).toEqual(['0', '1', '3']);
});

function pages(count: number) {
  return Array.from({ length: count }, (_, i) => page(`p${i}.md`));
}

test('a session keeps its latest 8,192 paths in accepted read order', () => {
  const views = new ConnectionViews(() => 1);
  views.remember('s', pages(8191));
  expect(views.seenBy('s')).toHaveLength(8191);
  views.remember('s', [page('last.md'), page('p0.md'), page('p1.md', 0)]);
  expect(views.seenBy('s')).toHaveLength(8192);
  views.remember('s', [page('new.md')]);
  expect(views.seenBy('s')).toHaveLength(8192);
  expect(views.lastSeen('s', storedDocumentPath('p0.md'))).toEqual({ epoch: 'e1', seq: 1 });
  expect(views.lastSeen('s', storedDocumentPath('p1.md'))).toBeUndefined();
  expect(views.lastSeen('s', storedDocumentPath('new.md'))).toBeDefined();
});

test('at 16,384 paths a member reclaims its coldest other session first', () => {
  const views = new ConnectionViews(() => 1);
  views.remember('warm', pages(8192));
  views.remember('cold', pages(3192));
  views.remember('warm', [page('p0.md', 2)]);
  views.remember('current', pages(4999));
  expect(views.seenBy('cold')).toHaveLength(3192);
  views.remember('current', [page('last.md')]);
  expect(views.seenBy('cold')).toHaveLength(3192);
  views.remember('current', [page('new.md')]);
  expect(views.seenBy('cold')).toHaveLength(0);
  expect(views.seenBy('warm')).toHaveLength(8192);
  expect(views.seenBy('current')).toHaveLength(5001);
});

test.each(['first', 'last'])(
  'three heavy members leave room for a light member arriving %s',
  (arrival) => {
    const views = new ConnectionViews(() => 1);
    const light = views.forMember('light');
    const heavy = ['a', 'b', 'c'].map((id) => views.forMember(id));
    const smallRead = page('plan.md');
    const total = () => [light, ...heavy].reduce((n, member) => n + member.seenBy('s').length, 0);
    if (arrival === 'first') light.remember('s', [smallRead]);
    const full = pages(8192);
    heavy[0].remember('s', full);
    heavy[1].remember('s', full);
    heavy[2].remember('s', full.slice(0, arrival === 'first' ? 8190 : 8191));
    expect(total()).toBe(24_575);
    heavy[2].remember('s', [page('next.md')]);
    expect(total()).toBe(24_576);
    if (arrival === 'first') heavy[2].remember('s', [page('last.md')]);
    else light.remember('s', [smallRead]);
    expect(light.seenBy('s')).toEqual([smallRead]);
    expect(total()).toBe(24_576);
    expect(
      heavy.filter((member) => !member.lastSeen('s', storedDocumentPath('p0.md'))),
    ).toHaveLength(1);
  },
);

test('a member pays for its name, session, paths and epochs, reclaiming other sessions before current paths', () => {
  const views = new ConnectionViews(() => 1, { memberBytes: 1620 }).forMember('a');
  const long = page('頁'.repeat(176));
  views.remember('x', [page('x')]);
  views.remember('s', [page('a')]);
  expect(views.seenBy('x')).toHaveLength(1);
  views.remember('s', [page('b')]);
  expect(views.seenBy('x')).toHaveLength(0);
  views.remember('s', [long]);
  expect(views.seenBy('s')).toHaveLength(3);
  views.remember('s', [page('b', 2, 'abc')]);
  expect(views.seenBy('s')).toEqual([long, page('b', 2, 'abc')]);
});

test('at the brain byte limit the largest holder loses the oldest path of its least recently used session', () => {
  const views = new ConnectionViews(() => 1, { brainBytes: 2722 });
  const light = views.forMember('l');
  const heavy = views.forMember('h');
  light.remember('s', [page('a')]);
  heavy.remember('x', [page('b')]);
  heavy.remember('y', [page('c')]);
  heavy.remember('x', [page('d')]);
  expect(heavy.seenBy('x')).toEqual([page('b'), page('d')]);
  heavy.remember('x', [page('d', 1, 'abc')]);
  expect(heavy.seenBy('x')).toEqual([page('b'), page('d', 1, 'abc')]);
  expect(heavy.seenBy('y')).toEqual([]);
  expect(light.seenBy('s')).toEqual([page('a')]);
});

test('snapshots do not extend the window, and only accepted reads refresh it', () => {
  let now = 0;
  const views = new ConnectionViews(() => now);
  views.remember('s', [page('equal'), page('late', 2), page('unversioned'), page('looked-up')]);
  now = DUPLICATE_WINDOW_MS - 1;
  views.remember('s', [
    page('equal'),
    page('late'),
    { documentPath: storedDocumentPath('unversioned'), version: undefined },
  ]);
  expect(views.seenBy('s')).toHaveLength(4);
  expect(views.lastSeen('s', storedDocumentPath('looked-up'))).toBeDefined();
  now++;
  expect(views.seenBy('s')).toEqual([page('equal')]);
  now += DUPLICATE_WINDOW_MS - 1;
  expect(views.seenBy('s')).toEqual([]);
});

test('empty and expired sessions return their full byte charges before admission', () => {
  let now = 0;
  const views = new ConnectionViews(() => now, { brainBytes: 1876 });
  const old = views.forMember('a');
  const live = views.forMember('b');
  const fresh = views.forMember('c');
  const read = page('p');
  old.remember('s', [read]);
  now++;
  live.remember('s', [read]);
  fresh.remember('s', []);
  fresh.remember('s', [{ ...read, version: undefined }]);
  expect(old.seenBy('s')).toEqual([read]);
  now = DUPLICATE_WINDOW_MS;
  fresh.remember('s', [read]);
  now = 1;
  expect(old.seenBy('s')).toEqual([]);
  expect(live.seenBy('s')).toEqual([read]);
  expect(fresh.seenBy('s')).toEqual([read]);
});

test('an oversized replacement forgets its old version without displacing another session', () => {
  const views = new ConnectionViews(() => 1, { memberBytes: 1618 }).forMember('a');
  views.remember('x', [page('x')]);
  views.remember('s', [page('a')]);
  expect(views.seenBy('s')).toEqual([page('a')]);
  views.remember('s', [page('a', 1, 'e'.repeat(400)), page('p'.repeat(400))]);
  expect(views.seenBy('s')).toEqual([]);
  views.remember('t', [page('y')]);
  expect(views.seenBy('x')).toEqual([page('x')]);
  expect(views.seenBy('t')).toEqual([page('y')]);
});

test('one member can retain three full local read budgets with independent sessions', () => {
  const views = new ConnectionViews(() => 1);
  const member = views.forMember('local');
  const batch = Array.from({ length: 5000 }, (_, i) =>
    page(`notes/plan-${i}.md`, 1, 'e2cfd501-439f-4fb0-bc49-a1da5ebec421'),
  );
  views.remember('a', [page('local.md')]);
  for (const id of ['a', 'b', 'c']) member.remember(id, batch);
  for (const id of ['a', 'b', 'c']) expect(member.seenBy(id)).toHaveLength(5000);
  expect(views.seenBy('a')).toEqual([page('local.md')]);
});

test('a new session takes its room from the member that holds the most', () => {
  const views = new ConnectionViews(() => 1, { brainBytes: 3000 });
  const light = views.forMember('light');
  const heavy = views.forMember('heavy');
  const read = page('one.md');
  light.remember('s', [read]);
  heavy.remember('a', [read]);
  heavy.remember('b', [read]);
  views.forMember('new').remember('s', [read]);
  expect(heavy.seenBy('a')).toEqual([]);
  expect(heavy.seenBy('b')).toEqual([read]);
  expect(light.seenBy('s')).toEqual([read]);
  expect(views.forMember('new').seenBy('s')).toEqual([read]);
});

test('expiry still frees capacity when the clock moves backwards between reads', () => {
  let now = 10;
  const views = new ConnectionViews(() => now, { sessionPaths: 2 });
  views.remember('s', [page('fresh')]);
  now = 0;
  views.remember('s', [page('older')]);
  expect(views.seenBy('s')).toHaveLength(2);
  now = DUPLICATE_WINDOW_MS;
  views.remember('s', [page('new')]);
  expect(views.seenBy('s')).toEqual([page('fresh'), page('new')]);
});

test.each(['memberBytes', 'brainBytes'])(
  'a single version fits exactly at its %s charge',
  (key) => {
    const read = page('p');
    const retained = (bytes: number) => {
      const views = new ConnectionViews(() => 1, { [key]: bytes }).forMember('a');
      views.remember('s', [read]);
      return views.seenBy('s');
    };
    expect(retained(937)).toEqual([]);
    expect(retained(938)).toEqual([read]);
    expect(retained(939)).toEqual([read]);
  },
);

test('a reply cannot restore an older version that its own reads evicted', () => {
  const views = new ConnectionViews(() => 1, { sessionPaths: 2 });
  views.remember('s', [page('plan.md', 2)]);
  views.remember('s', [page('a'), page('b'), page('plan.md', 1)]);
  expect(views.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
  expect(views.seenBy('s')).toEqual([page('a'), page('b')]);
});

test('at the brain byte limit the member holding the most bytes loses history, not the one with the most sessions and paths', () => {
  const views = new ConnectionViews(() => 1, { brainBytes: 3100 });
  const long = views.forMember('l');
  const many = views.forMember('m');
  long.remember('s', [page('p'.repeat(500))]);
  many.remember('s', [page('a'), page('b')]);
  expect(long.seenBy('s')).toHaveLength(1);
  many.remember('t', [page('c')]);
  expect(long.seenBy('s')).toEqual([]);
  expect(many.seenBy('s')).toEqual([page('a'), page('b')]);
  expect(many.seenBy('t')).toEqual([page('c')]);
});

test('a fresh read skipped after trimming keeps an overlapping older reply from becoming the base', () => {
  const views = new ConnectionViews(() => 1, { sessionPaths: 2 });
  const fresh = views.mark();
  views.remember('s', [page('x'), page('y'), page('z')]);
  const stale = views.mark();
  views.remember('s', [page('plan.md', 2)], fresh);
  views.remember('s', [page('plan.md', 1)], stale);
  expect(views.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
  expect(views.seenBy('s')).not.toContainEqual(page('plan.md', 1));
});

test('a reply cannot replace a version remembered before it started and evicted while it ran', () => {
  const views = new ConnectionViews(() => 1, { sessionPaths: 2 });
  views.remember('s', [page('plan.md', 2)]);
  const since = views.mark();
  views.remember('s', [page('a'), page('b')]);
  views.remember('s', [page('plan.md', 1)], since);
  expect(views.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
});

test('refreshing a member’s only path does not discard another member’s first read', () => {
  const views = new ConnectionViews(() => 1, { brainBytes: 2500 });
  const first = views.forMember('a');
  const since = first.mark();
  const busy = views.forMember('b');
  busy.remember('s1', [page('one')]);
  busy.remember('s2', [page('two')]);
  views.forMember('c').remember('s', [page('three')]);
  busy.remember('s2', [page('two', 2)]);
  first.remember('s', [page('mine')], since);
  expect(first.seenBy('s')).toEqual([page('mine')]);
});

test('a delayed older reply stays out after another member evicts the last session', () => {
  let now = 1;
  const views = new ConnectionViews(() => now, { brainBytes: 1500 });
  const alex = views.forMember('alex');
  const since = alex.mark();
  alex.remember('s', [page('plan.md', 2)]);
  views.forMember('sam').remember('t', [page('x')]);
  expect(alex.seenBy('s')).toEqual([]);
  now += DUPLICATE_WINDOW_MS;
  alex.remember('s', [page('plan.md', 1)], since);
  expect(alex.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
  expect(alex.seenBy('s')).toEqual([]);
});

test('what a caller recalls fills the gaps of what the brain still knows', () => {
  const known = new ConnectionViews();
  known.remember('s', [
    page('silent.md', 3),
    page('newer.md', 5),
    page('recreated.md', 1, 'e2'),
    page('other.md', 1),
  ]);
  known.remember('s', [{ ...page('silent.md'), version: { epoch: 'e1', seq: 4, unshown: true } }]);
  const recalled = [
    page('forgotten.md', 2),
    page('silent.md', 4),
    page('newer.md', 2),
    page('recreated.md', 9),
  ];

  const views = recalling(
    known,
    new Map(recalled.map(({ documentPath, version }) => [documentPath, version])),
  );

  expect(new Map(views.seenBy('s').map((seen) => [seen.documentPath, seen.version]))).toEqual(
    new Map([
      ['other.md', { epoch: 'e1', seq: 1 }],
      ['forgotten.md', { epoch: 'e1', seq: 2 }],
      ['silent.md', { epoch: 'e1', seq: 4 }],
      ['newer.md', { epoch: 'e1', seq: 5 }],
      ['recreated.md', { epoch: 'e2', seq: 1 }],
    ]),
  );
});

test.each([
  { read: 'a newer version', seq: 5 },
  { read: 'the same version', seq: 3 },
  { read: 'an older version', seq: 1 },
])(
  'after a refused command read $read, a version that was told counts as in a brain that kept its memory',
  ({ seq }) => {
    const documentPath = storedDocumentPath('plan.md');
    const told = { epoch: 'e1', seq: 3 };
    const refused = asLimit({ documentPath, version: { epoch: 'e1', seq } });
    const awake = new ConnectionViews(() => 1_000);
    const restarted = new ConnectionViews(() => 1_000);
    awake.remember('s', [{ documentPath, version: told }]);
    for (const views of [awake, restarted]) views.remember('s', [refused]);

    const recalled = recalling(restarted, new Map([[documentPath, told]]));

    expect(recalled.lastSeen('s', documentPath)).toEqual(told);
    expect(awake.lastSeen('s', documentPath)).toEqual(told);
  },
);
