import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkNoteWindowMainAction } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ChatEntryPoint } from '@/lib/acp/chat-open-timing';
import { heldNewChatSettings } from '@/lib/acp/held-new-chat-settings';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';
import { pageEvent, pageTarget } from '@/lib/page-event';

export interface AgentThreadLaunchDetail {
  readonly agent: ChatAgentRef | null;
  readonly prompt: string | null;
  readonly documentPath: string | null;
  readonly sharesPage?: boolean;
  readonly titleHint: string | null;
  readonly attachments: readonly AttachmentPart[] | null;
  readonly attachmentDraftId?: string;
  readonly newChatSettings?: ResolvedNewChatSettings | null;
  readonly clickedAt?: number;
  readonly entryPoint?: ChatEntryPoint;
  readonly filesLost?: () => boolean;
  readonly parking?: {
    readonly retry?: () => boolean;
    readonly parked: () => void;
    readonly resume: () => boolean;
  };
  readonly onSettled?: (started: boolean | 'forwarded', message?: string) => void;
}

type NoteWindowAgentThreadAction = Extract<OkNoteWindowMainAction, { kind: 'agent-thread' }>;

function toNoteWindowAgentThreadAction(
  detail: AgentThreadLaunchDetail,
): NoteWindowAgentThreadAction {
  const { agent, prompt, documentPath, titleHint } = detail;
  return {
    kind: 'agent-thread',
    agentSource: agent?.source ?? 'registry',
    agentId: agent?.id ?? '',
    prompt,
    documentPath,
    titleHint,
    newChatSettings: heldNewChatSettings(agent?.id ?? ''),
  };
}

const OPENING_WINDOW_ONLY_KEYS: ReadonlySet<string> = new Set([
  'filesLost',
  'parking',
  'onSettled',
  'clickedAt',
  'entryPoint',
  'sharesPage',
]);

function warnDroppedByNoteWindowChannel(
  detail: AgentThreadLaunchDetail,
  forwarded: NoteWindowAgentThreadAction,
): void {
  const forwardedKeys = new Set([...Object.keys(forwarded), 'agent']);
  for (const [key, value] of Object.entries(detail)) {
    if (forwardedKeys.has(key) || OPENING_WINDOW_ONLY_KEYS.has(key)) continue;
    const droppedCount = Array.isArray(value) ? value.length : value == null ? 0 : 1;
    if (droppedCount > 0) {
      console.warn(
        `[agent-threads] the note-window launch channel carries no ${key} — dropping`,
        droppedCount,
        'value(s) from the forwarded launch',
      );
    }
  }
}

const agentThreadLaunch = pageEvent<AgentThreadLaunchDetail>('openknowledge:agent-thread-launch');

export const subscribeToAgentThreadLaunchRequests = agentThreadLaunch.subscribe;

export function requestAgentThreadLaunch(
  detail: AgentThreadLaunchDetail,
  target: EventTarget = pageTarget(),
): boolean {
  const action = toNoteWindowAgentThreadAction(detail);
  if (
    routeNoteWindowActionToMain(action, target, (forwarded) =>
      detail.onSettled?.(forwarded ? 'forwarded' : false),
    )
  ) {
    warnDroppedByNoteWindowChannel(detail, action);
    return true;
  }
  return agentThreadLaunch.emit(detail, target);
}
