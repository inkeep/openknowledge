import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import type { PlaceRef } from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import {
  type ChatBrain,
  type ChatHistorySection,
  chatHistoryGroups,
  chatsNeedingYou,
  withShownBrainChats,
  workspaceChatSections,
} from './chat-history';

const HERE: PlaceRef = { host: 'device' };
const ELSEWHERE = {
  host: 'cloud',
  account: { server: 'https://cloud.example', accountId: 'me' },
  workspaceId: 'acme',
} as Extract<PlaceRef, { host: 'cloud' }>;

function chat(
  title: string,
  brain: ChatBrain,
  lastActivityAt = 1,
  status: OkAgentChat['status'] | 'closed' = 'ready',
): OkAgentChat {
  return {
    threadId: title,
    title,
    agent: { source: 'registry', id: 'claude-acp', name: 'Claude' },
    status: status === 'closed' ? 'exited' : status,
    archived: status === 'closed',
    lastActivityAt,
    brain,
  };
}

const folder = (projectId: string): ChatBrain => ({ kind: 'folder', projectId });

function section(name: string, chats: readonly OkAgentChat[]): ChatHistorySection {
  return { brain: folder(name), name, chats };
}

function outline(sections: readonly ChatHistorySection[], query = '', locale = 'en') {
  return chatHistoryGroups(sections, { query, locale }).map(({ name, chats }) => [
    name,
    chats.map(({ title }) => title),
  ]);
}

describe('the chats of a workspace', () => {
  test('are the ones of its brains and its Home, each under the name the workspace gives it', () => {
    const chats = [
      chat('In Notes', folder('notes')),
      chat('In a brain of another workspace', { kind: 'cloud', brainId: 'notes' }, 9, 'running'),
      chat('Asked in another workspace', { kind: 'cloud', brainId: 'x' }, 9, 'awaiting_permission'),
      chat('From this Home', { kind: 'home', place: HERE, name: 'This Mac' }),
      chat('From another Home', { kind: 'home', place: ELSEWHERE }),
    ];
    const sections = workspaceChatSections({
      chats,
      home: { place: HERE, name: 'Home' },
      brains: [
        { brain: folder('notes'), name: 'Field notes' },
        { brain: folder('empty'), name: 'Empty' },
      ],
    });
    expect(outline(sections)).toEqual([
      ['Home', ['From this Home']],
      ['Field notes', ['In Notes']],
    ]);
    expect(sections.reduce((sum, { chats }) => sum + chatsNeedingYou(chats), 0)).toBe(0);
  });
});

describe("each group's place, which opening, renaming and deleting its chats go to", () => {
  const hosts = (place: PlaceRef, ...brains: readonly ChatBrain[]) =>
    workspaceChatSections({
      chats: [],
      home: { place, name: 'Home' },
      brains: brains.map((brain) => ({ brain, name: 'Any' })),
    }).map(({ host }) => host);

  test('is a brain on this computer, or a Cloud brain on the server of the workspace', () => {
    expect(hosts(HERE, folder('notes'))).toEqual(['home:this-computer', 'local/notes']);
    expect(hosts(ELSEWHERE, { kind: 'cloud', brainId: 'brn_1' })).toEqual([
      'home:https%3A%2F%2Fcloud.example/a/me/w/acme',
      'https%3A%2F%2Fcloud.example/b/brn_1',
    ]);
  });
});

describe('the brain on screen in Chat history', () => {
  const listed = [
    section('Notes', [chat('As the computer lists it', folder('Notes'))]),
    section('Recipes', [chat('Bread', folder('Recipes'))]),
  ];
  const shown = section('Notes', [chat('As the panel has it', folder('Notes'))]);

  const NONE: ReadonlySet<string> = new Set();
  const loaded = { loaded: true, openThreadIds: NONE, deletedThreadIds: NONE };

  test('lists its open chats as its own panel has them, and the rest as the computer has them', () => {
    const notes = folder('Notes');
    const inPanel = (threadId: string, title: string) => ({ ...chat(title, notes), threadId });
    const computer = [
      section('Notes', [
        { ...chat('Open, before its rename', notes), threadId: 'open' },
        { ...chat('Renamed in another window', notes), threadId: 'renamed' },
        chat('Started in another window', notes),
        chat('Deleted here a moment ago', notes),
      ]),
    ];
    const panel = section('Notes', [
      inPanel('open', 'Open, renamed here'),
      inPanel('started', 'Open, started here a moment ago'),
      inPanel('renamed', 'Before another window renamed it'),
      inPanel('deleted', 'Deleted in another window'),
    ]);
    expect(
      outline(
        withShownBrainChats(computer, panel, {
          loaded: true,
          openThreadIds: new Set(['open', 'started']),
          deletedThreadIds: new Set(['Deleted here a moment ago']),
        }),
      ),
    ).toEqual([
      [
        'Notes',
        [
          'Started in another window',
          'Open, renamed here',
          'Renamed in another window',
          'Open, started here a moment ago',
        ],
      ],
    ]);
  });

  test('lists a chat again when the brain still has it after this window tried to delete it', () => {
    const kept = chat('Kept', folder('Notes'));
    expect(
      outline(
        withShownBrainChats([section('Notes', [kept])], section('Notes', [kept]), {
          ...loaded,
          deletedThreadIds: new Set(['Kept']),
        }),
      ),
    ).toEqual([['Notes', ['Kept']]]);
  });

  test('lists the chats the computer has until its own panel has its list', () => {
    expect(
      outline(withShownBrainChats(listed, { ...shown, chats: [] }, { ...loaded, loaded: false })),
    ).toEqual([
      ['Notes', ['As the computer lists it']],
      ['Recipes', ['Bread']],
    ]);
  });

  test('is listed alone before the chats of the other brains are known, and beside them when the workspace does not list it', () => {
    expect(outline(withShownBrainChats(null, shown, loaded))).toEqual([
      ['Notes', ['As the panel has it']],
    ]);
    expect(outline(withShownBrainChats(listed.slice(1), shown, loaded))).toEqual([
      ['Notes', ['As the panel has it']],
      ['Recipes', ['Bread']],
    ]);
  });
});

describe('chat history groups', () => {
  test('sort Home first, then brains A to Z in the language of the window, and never by activity', () => {
    const home: ChatHistorySection = {
      brain: { kind: 'home', place: HERE },
      name: 'Home',
      chats: [chat('Start', { kind: 'home', place: HERE })],
    };
    const brains = ['zebra', 'Brain 10', 'ångström', 'Brain 2', 'Alpha'].map((name, index) =>
      section(name, [chat(`In ${name}`, folder(name), 100 - index)]),
    );
    const names = (locale: string) =>
      chatHistoryGroups([...brains, home], { query: '', locale }).map(({ name }) => name);
    expect(names('en')).toEqual(['Home', 'Alpha', 'ångström', 'Brain 2', 'Brain 10', 'zebra']);
    expect(names('sv')).toEqual(['Home', 'Alpha', 'Brain 2', 'Brain 10', 'zebra', 'ångström']);
  });

  test('list chats newest first', () => {
    const notes = folder('Notes');
    expect(
      outline([
        section('Notes', [chat('Old', notes, 1), chat('New', notes, 3), chat('Mid', notes, 2)]),
      ]),
    ).toEqual([['Notes', ['New', 'Mid', 'Old']]]);
  });

  test('keep only the chats a search names, and count every chat that needs you either way', () => {
    const notes = folder('Notes');
    const sections = [
      section('Notes', [
        chat('Plan the launch', notes, 5, 'awaiting_permission'),
        chat('Sign in first', notes, 4, 'auth_required'),
        chat('Draft', notes, 3, 'running'),
        chat('Done long ago', notes, 2, 'closed'),
      ]),
      section('Recipes', [chat('Scale the bread', folder('Recipes'))]),
    ];
    expect(outline(sections, '  LAUNCH ')).toEqual([['Notes', ['Plan the launch']]]);
    expect(outline(sections, 'done')).toEqual([['Notes', ['Done long ago']]]);
    expect(outline(sections, '   ')).toEqual(outline(sections));
    for (const query of ['', 'launch'])
      expect(chatHistoryGroups(sections, { query, locale: 'en' })[0]?.needYou).toBe(2);
  });
});

describe('active chats', () => {
  test('are the ones whose agent is running, whether it is answering, asking or waiting for the next message', () => {
    const notes = folder('Notes');
    const sections = [
      section('Notes', [
        chat('Answering', notes, 9, 'running'),
        chat('Starting', notes, 8, 'spawning'),
        chat('Asking', notes, 7, 'awaiting_permission'),
        chat('Signed out', notes, 6, 'auth_required'),
        chat('Answered', notes, 5, 'ready'),
        chat('Crashed', notes, 4, 'error'),
        chat('Stopped', notes, 3, 'exited'),
        chat('Closed', notes, 2, 'closed'),
      ]),
      section('Recipes', [chat('Scale the bread', folder('Recipes'), 1, 'closed')]),
    ];
    const listed = (query: string) =>
      chatHistoryGroups(sections, { query, locale: 'en', activity: 'active' }).map(
        ({ name, chats }) => [name, chats.map(({ title }) => title)],
      );
    expect(listed('')).toEqual([
      ['Notes', ['Answering', 'Starting', 'Asking', 'Signed out', 'Answered']],
    ]);
    expect(listed('ans')).toEqual([['Notes', ['Answering', 'Answered']]]);
  });
});

describe('the chats of every workspace', () => {
  const MINUTE = 60_000;
  const outlineByRecency = (sections: readonly ChatHistorySection[], query = '') =>
    chatHistoryGroups(sections, { query, locale: 'en', order: 'recent' }).map(
      ({ name, workspace }) => `${name} · ${workspace}`,
    );
  const inWorkspace = (
    workspace: string,
    brain: string,
    ...times: readonly number[]
  ): ChatHistorySection => ({
    brain: folder(`${workspace}/${brain}`),
    name: brain,
    workspace,
    chats: times.map((at) => chat(`${brain} at ${at}`, folder(brain), at * MINUTE)),
  });
  const home: ChatHistorySection = {
    brain: { kind: 'home', place: HERE },
    name: 'Home',
    workspace: 'This computer',
    chats: [chat('From Home', { kind: 'home', place: HERE }, 2 * MINUTE)],
  };

  test('put the brain with the newest chat first, Home among them, whatever workspace it is in', () => {
    expect(
      outlineByRecency([
        home,
        inWorkspace('Acme', 'Design', 1, 9),
        inWorkspace('Globex', 'Design', 5),
        inWorkspace('Acme', 'Engineering', 3, 4),
      ]),
    ).toEqual(['Design · Acme', 'Design · Globex', 'Engineering · Acme', 'Home · This computer']);
  });

  test('keep brains whose agents are answering at the same time from trading places', () => {
    const answering = (design: number, notes: number) =>
      outlineByRecency([
        inWorkspace('Acme', 'Notes', 7 + notes),
        inWorkspace('Globex', 'Design', 7 + design),
      ]);
    expect(answering(0.1, 0.2)).toEqual(['Design · Globex', 'Notes · Acme']);
    expect(answering(0.3, 0.2)).toEqual(['Design · Globex', 'Notes · Acme']);
  });
});
