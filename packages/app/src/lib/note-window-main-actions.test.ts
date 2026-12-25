import type {
  OkNoteWindowMainAction,
  OkNoteWindowMainActionResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { revealComments, revealQueue } from '@/comments/reveal-queue';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { requestTerminalLaunch } from '@/components/handoff/terminal-launch-events';
import {
  type AgentThreadLaunchDetail,
  requestAgentThreadLaunch,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { dispatchNoteWindowMainAction } from '@/components/NoteWindowMainActionReceiver';

const heldSettingEntry = vi.hoisted(() => vi.fn());
vi.mock('@/settings/root/setting-reader', () => ({ heldSettingEntry }));

function installNoteBridge(
  answer: () => Promise<OkNoteWindowMainActionResult> = async () => ({ ok: true }),
) {
  const dispatchToMain = vi.fn((_action: OkNoteWindowMainAction) => answer());
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      okDesktop: { windowKind: 'note', config: {}, noteWindow: { dispatchToMain } },
    }),
  );
  return dispatchToMain;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  heldSettingEntry.mockReset();
});

const REVIEW_THIS_NOTE = {
  agent: { source: 'registry', id: 'claude' },
  prompt: 'Review this note',
  documentPath: 'notes/alpha',
  titleHint: 'Review',
  attachments: null,
} as const satisfies AgentThreadLaunchDetail;

function saveNewChatChoices(value: Record<string, unknown>): void {
  heldSettingEntry.mockReturnValue({
    value,
    source: 'chosen',
    capabilities: { change: { allowed: true, reasons: [] } },
  });
}

function crossToMainWindow(launch: AgentThreadLaunchDetail): AgentThreadLaunchDetail[] {
  const dispatchToMain = installNoteBridge();
  requestAgentThreadLaunch(launch);
  const mainWindow = new EventTarget();
  const received: AgentThreadLaunchDetail[] = [];
  subscribeToAgentThreadLaunchRequests((detail) => received.push(detail), mainWindow);
  for (const [action] of dispatchToMain.mock.calls) {
    dispatchNoteWindowMainAction(structuredClone(action), mainWindow);
  }
  return received;
}

describe('what a note window asks of the window that shows its brain', () => {
  test('text for the open chat, a terminal launch and a look at comments cross as they were asked', () => {
    const dispatchToMain = installNoteBridge();

    requestActiveTerminalInput('Review this passage', { newTab: true, submit: true });
    requestTerminalLaunch('Review this note', 'codex', { stage: false });
    revealComments('doc', 'notes/alpha');
    revealQueue('notes/alpha');

    expect(dispatchToMain.mock.calls.map(([action]) => action)).toEqual([
      { kind: 'active-input', text: 'Review this passage', newTab: true, submit: true },
      { kind: 'terminal-launch', prompt: 'Review this note', cli: 'codex', stage: false },
      { kind: 'reveal-comments', documentPath: 'notes/alpha', scope: 'doc' },
      { kind: 'reveal-comments', documentPath: 'notes/alpha', scope: 'queue' },
    ]);
  });

  test("a chat launch arrives with its agent, prompt and page, and the note window's choices for that agent", () => {
    saveNewChatChoices({
      claude: { configOptions: { model: 'opus', effort: null }, mode: 'plan' },
      codex: { configOptions: { model: 'gpt' } },
    });
    expect(crossToMainWindow(REVIEW_THIS_NOTE)).toEqual([
      {
        ...REVIEW_THIS_NOTE,
        newChatSettings: { configOptions: { model: 'opus' }, mode: 'plan' },
        entryPoint: 'note-window',
      },
    ]);
  });

  test('a chat launch says when nothing was chosen for its agent, apart from choices not read yet', () => {
    saveNewChatChoices({ codex: { configOptions: { model: 'gpt' } } });
    expect(crossToMainWindow(REVIEW_THIS_NOTE)).toMatchObject([
      { newChatSettings: { configOptions: {} } },
    ]);
    heldSettingEntry.mockReset();
    expect(crossToMainWindow(REVIEW_THIS_NOTE)).toMatchObject([{ newChatSettings: null }]);
  });

  test('a chat launch that names no agent arrives naming none', () => {
    expect(crossToMainWindow({ ...REVIEW_THIS_NOTE, agent: null })).toMatchObject([
      { agent: null, prompt: 'Review this note' },
    ]);
  });

  test.each([
    ['takes it', async () => ({ ok: true }), 'forwarded'],
    ['refuses it', async () => ({ ok: false, reason: 'project-not-open' }), false],
    [
      'cannot be reached',
      async () => {
        throw new Error('the window is gone');
      },
      false,
    ],
  ] satisfies [string, () => Promise<OkNoteWindowMainActionResult>, 'forwarded' | false][])(
    'the note window learns that the main window %s',
    async (_how, answer, outcome) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      installNoteBridge(answer);
      const onSettled = vi.fn();
      requestAgentThreadLaunch({ ...REVIEW_THIS_NOTE, onSettled });
      await vi.waitFor(() => expect(onSettled.mock.calls).toEqual([[outcome]]));
    },
  );
});
