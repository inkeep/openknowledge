import type {
  ThreadAuthMethod,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  clickableAuthMethods,
  isThreadResumable,
  manualAuthMethods,
  terminalAuthMethods,
  threadAuthOffer,
  threadAuthOfferWithoutSignInMethods,
} from './thread-auth-offer';

const OAUTH: ThreadAuthMethod = { id: 'oauth', name: 'OAuth' };
const CLI: ThreadAuthMethod = { id: 'cli', name: 'CLI', kind: 'terminal' };
const LAUNCHABLE: ThreadAuthMethod = {
  id: 'auggie-login',
  name: 'Log in with Auggie',
  kind: 'terminal',
  terminalLaunchAvailable: true,
};

const INCOMPLETE: ThreadAuthMethod = { ...LAUNCHABLE, incompleteClaudeRuntime: true };

const STATUSES: readonly ThreadStatus[] = [
  'installing',
  'spawning',
  'ready',
  'auth_required',
  'authenticating',
  'running',
  'awaiting_permission',
  'exited',
  'error',
];

const RESUME = {
  kind: 'resume',
  headline: 'Claude needed you to sign in. Resume this chat to try again.',
  actionLabel: 'Resume chat',
};
const NEW_CHAT = {
  kind: 'new-chat',
  headline: "Claude isn't running. Start a new chat to sign in.",
  actionLabel: 'New chat with Claude',
};
const RETRY_SIGN_IN = {
  kind: 'retry',
  headline: 'Claude needs you to sign in.',
  actionLabel: 'Try again',
};
const RETRY_ERROR = {
  kind: 'retry',
  headline: 'Claude stopped with an error.',
  actionLabel: 'Try again',
};
const TERMINAL = {
  kind: 'terminal-sign-in',
  headline: 'Claude needs you to sign in.',
  actionLabel: 'Open terminal to sign in',
};
const INCOMPLETE_GUIDANCE =
  "If the terminal can't find Claude, the Claude adapter installation is incomplete.";
const DESCRIBED = { kind: 'none', headline: 'Claude needs you to sign in.', actionLabel: null };
const HISTORY = { kind: 'none', headline: 'Claude needed you to sign in.', actionLabel: null };
const SIGN_IN = {
  kind: 'sign-in',
  headline: 'Sign in to Claude to continue.',
  actionLabel: 'Sign in',
  terminalMethods: [],
};

test('each way to sign in is a button, an entry the person follows, or a command for the terminal', () => {
  const methods: readonly ThreadAuthMethod[] = [
    OAUTH,
    { id: 'browser', name: 'Browser', kind: 'oauth' },
    CLI,
    { id: 'key', name: 'API key', kind: 'env_var' },
    LAUNCHABLE,
  ];
  const ids = (some: readonly ThreadAuthMethod[]) => some.map((method) => method.id);

  expect(ids(clickableAuthMethods(methods))).toEqual(['oauth', 'browser']);
  expect(ids(manualAuthMethods(methods))).toEqual(['cli', 'key', 'auggie-login']);
  expect(ids(terminalAuthMethods(methods))).toEqual(['auggie-login']);
});

describe('what a chat waiting for sign-in offers', () => {
  test.for<{
    given: string;
    methods: readonly ThreadAuthMethod[];
    cli?: 'claude';
    terminal?: true;
    offer: object;
  }>([
    { given: 'a method to click', methods: [OAUTH], offer: SIGN_IN },
    {
      given: 'a method to click beside a terminal command',
      methods: [LAUNCHABLE, OAUTH],
      cli: 'claude',
      terminal: true,
      offer: { ...SIGN_IN, terminalMethods: [LAUNCHABLE] },
    },
    {
      given: 'a terminal command and no harness CLI',
      methods: [LAUNCHABLE],
      terminal: true,
      offer: { ...TERMINAL, terminalMethods: [LAUNCHABLE] },
    },
    {
      given: 'a terminal command whose Claude adapter is incomplete',
      methods: [INCOMPLETE],
      terminal: true,
      offer: {
        ...TERMINAL,
        terminalMethods: [INCOMPLETE],
        guidance: INCOMPLETE_GUIDANCE,
      },
    },
    {
      given: 'a whole terminal command before an incomplete one',
      methods: [LAUNCHABLE, INCOMPLETE],
      terminal: true,
      offer: { ...TERMINAL, terminalMethods: [LAUNCHABLE, INCOMPLETE] },
    },
    {
      given: 'a method to click beside an incomplete terminal command',
      methods: [OAUTH, INCOMPLETE],
      terminal: true,
      offer: { ...SIGN_IN, terminalMethods: [INCOMPLETE], guidance: INCOMPLETE_GUIDANCE },
    },
    {
      given: 'a method to click beside a terminal command and no terminal',
      methods: [OAUTH, LAUNCHABLE],
      offer: SIGN_IN,
    },
    { given: 'a terminal command and no terminal', methods: [LAUNCHABLE], offer: DESCRIBED },
    { given: 'a method to follow elsewhere', methods: [CLI], offer: DESCRIBED },
    {
      given: 'a method to follow elsewhere and the harness CLI',
      methods: [CLI],
      cli: 'claude',
      terminal: true,
      offer: TERMINAL,
    },
    { given: 'no method', methods: [], offer: RETRY_SIGN_IN },
    {
      given: 'no method and the harness CLI',
      methods: [],
      cli: 'claude',
      terminal: true,
      offer: TERMINAL,
    },
  ])('$given', ({ methods, cli = null, terminal = false, offer }) => {
    expect(
      threadAuthOffer({
        authMethods: methods,
        agentName: 'Claude',
        terminalCli: cli,
        terminalAvailable: terminal,
      }),
    ).toEqual(offer);
  });
});

describe('what a sign-in notice offers once its methods are gone', () => {
  const offersByStatus = (chat: {
    archived: boolean;
    resumable: boolean;
    terminalCli: 'claude' | null;
  }) =>
    Object.fromEntries(
      STATUSES.map((status) => [
        status,
        threadAuthOfferWithoutSignInMethods({ ...chat, status, agentName: 'Claude' }),
      ]),
    );
  const live = {
    installing: HISTORY,
    spawning: HISTORY,
    ready: HISTORY,
    auth_required: RETRY_SIGN_IN,
    authenticating: RETRY_SIGN_IN,
    running: HISTORY,
    awaiting_permission: HISTORY,
    exited: NEW_CHAT,
    error: RETRY_ERROR,
  };

  test('a live chat offers what its status allows, and the terminal where the harness CLI is there', () => {
    const chat = { archived: false, resumable: true };
    expect(offersByStatus({ ...chat, terminalCli: null })).toEqual(live);
    expect(offersByStatus({ ...chat, terminalCli: 'claude' })).toEqual({
      ...live,
      auth_required: TERMINAL,
      authenticating: TERMINAL,
    });
  });

  test('a saved chat offers to resume, or a new chat where it cannot, whatever its status', () => {
    const each = (offer: object) => Object.fromEntries(STATUSES.map((status) => [status, offer]));
    for (const terminalCli of [null, 'claude'] as const) {
      expect(offersByStatus({ archived: true, resumable: true, terminalCli })).toEqual(
        each(RESUME),
      );
      expect(offersByStatus({ archived: true, resumable: false, terminalCli })).toEqual(
        each(NEW_CHAT),
      );
    }
  });
});

test('a chat is resumable unless its server says it is not', () => {
  expect(isThreadResumable({})).toBe(true);
  expect(isThreadResumable({ resumable: true })).toBe(true);
  expect(isThreadResumable({ resumable: false })).toBe(false);
});
