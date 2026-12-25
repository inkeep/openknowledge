import { expect, test } from 'vitest';
import {
  accountChangeNoted,
  boundAccountId,
  PAGE_ACCOUNT_START,
  type PageAccountEvent,
  type PageAccountSession,
  type PageAccountState,
  transitionPageAccount,
} from './page-account-state';

const SAM = 'user_sam';
const KIM = 'user_kim';

const unbound: PageAccountSession = { kind: 'unbound' };
const boundToSam: PageAccountSession = { kind: 'bound', accountId: SAM };
const changedUnbound: PageAccountSession = { kind: 'account-changed', accountId: null };
const changedFromSam: PageAccountSession = { kind: 'account-changed', accountId: SAM };
const endedUnbound: PageAccountSession = { kind: 'ended', accountId: null, accountChanged: false };
const endedForSam: PageAccountSession = { kind: 'ended', accountId: SAM, accountChanged: false };
const endedThenChanged: PageAccountSession = {
  kind: 'ended',
  accountId: SAM,
  accountChanged: true,
};
const endedUnboundThenChanged: PageAccountSession = {
  kind: 'ended',
  accountId: null,
  accountChanged: true,
};

const idle = PAGE_ACCOUNT_START.signOut;
const signingOut: PageAccountState['signOut'] = { kind: 'signing-out' };

const answeredBySam: PageAccountEvent = { kind: 'account-answered', accountId: SAM };
const answeredByKim: PageAccountEvent = { kind: 'account-answered', accountId: KIM };
const anotherAnswered: PageAccountEvent = { kind: 'another-account-answered' };
const sessionEnded: PageAccountEvent = { kind: 'session-ended' };

test.each<[string, PageAccountSession, PageAccountEvent, PageAccountSession]>([
  ['the first account that answers binds the page', unbound, answeredBySam, boundToSam],
  ['a bound page keeps its account', boundToSam, answeredByKim, boundToSam],
  [
    'a change noted first still lets an account bind',
    changedUnbound,
    answeredBySam,
    changedFromSam,
  ],
  ['a noted change keeps the account', changedFromSam, answeredByKim, changedFromSam],
  [
    'an ended session still lets an account bind',
    endedUnboundThenChanged,
    answeredBySam,
    endedThenChanged,
  ],
  ['an ended session keeps its account', endedForSam, answeredByKim, endedForSam],
  ['another account notes a change before any bound', unbound, anotherAnswered, changedUnbound],
  ['another account notes a change', boundToSam, anotherAnswered, changedFromSam],
  ['a change is noted once', changedFromSam, anotherAnswered, changedFromSam],
  ['another account notes a change after the end', endedForSam, anotherAnswered, endedThenChanged],
  ['a change after the end is noted once', endedThenChanged, anotherAnswered, endedThenChanged],
  ['a session ends before any account bound', unbound, sessionEnded, endedUnbound],
  ['a session ends for its account', boundToSam, sessionEnded, endedForSam],
  ['the end clears a change noted before it', changedFromSam, sessionEnded, endedForSam],
  ['a session ends once', endedThenChanged, sessionEnded, endedThenChanged],
])('%s', (_step, from, event, to) => {
  const before: PageAccountState = { ...PAGE_ACCOUNT_START, session: from, signOut: signingOut };

  const after = transitionPageAccount(before, event);

  expect(after).toEqual({ ...before, session: to });
  expect(after === before, 'the same state when nothing changed').toBe(from === to);
});

test.each([
  { from: changedFromSam, to: boundToSam },
  { from: changedUnbound, to: unbound },
  { from: endedThenChanged, to: endedForSam },
])(
  'a change noted while $from.kind for $from.accountId is taken back once in the life of a page',
  ({ from, to }) => {
    const takenBack: PageAccountEvent = { kind: 'change-taken-back' };
    const nothingNoted: PageAccountState = { ...PAGE_ACCOUNT_START, session: to };
    expect(transitionPageAccount(nothingNoted, takenBack)).toBe(nothingNoted);

    const back = transitionPageAccount({ ...PAGE_ACCOUNT_START, session: from }, takenBack);
    expect(back.session).toEqual(to);

    const changedAgain = transitionPageAccount(back, anotherAnswered);
    expect(accountChangeNoted(changedAgain.session)).toBe(true);
    expect(transitionPageAccount(changedAgain, takenBack)).toBe(changedAgain);
  },
);

test.each<[string, PageAccountState['signOut'], PageAccountEvent, PageAccountState['signOut']]>([
  ['begins', idle, { kind: 'sign-out-began' }, signingOut],
  ['already under way does not begin again', signingOut, { kind: 'sign-out-began' }, signingOut],
  ['is cancelled', signingOut, { kind: 'sign-out-cancelled' }, idle],
  ['that never began is not cancelled', idle, { kind: 'sign-out-cancelled' }, idle],
])('a sign-out %s, whatever the session', (_step, from, event, to) => {
  const before: PageAccountState = { ...PAGE_ACCOUNT_START, session: endedForSam, signOut: from };

  const after = transitionPageAccount(before, event);

  expect(after).toEqual({ ...before, signOut: to });
  expect(after === before, 'the same state when nothing changed').toBe(from === to);
});

test('every session tells the account it is bound to and whether another account answered', () => {
  expect(
    [unbound, boundToSam, changedUnbound, changedFromSam, endedForSam, endedThenChanged].map(
      (session) => [boundAccountId(session), accountChangeNoted(session)],
    ),
  ).toEqual([
    [null, false],
    [SAM, false],
    [null, true],
    [SAM, true],
    [SAM, false],
    [SAM, true],
  ]);
});
