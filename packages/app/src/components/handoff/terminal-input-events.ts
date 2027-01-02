import { t } from '@lingui/core/macro';
import type { ThreadLaunchOutcome } from '@/lib/acp/launch-agent-thread';
import type { PassageAttachment } from '@/lib/acp/passage-attachment';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';
import { pageEvent, pageTarget } from '@/lib/page-event';
import { toast } from '@/lib/toast';

export interface ActiveTerminalInputDetail {
  readonly text: string;
  readonly newTab: boolean;
  readonly submit: boolean;
  readonly target?: 'agents';
  readonly fromMarkdown?: boolean;
  readonly passage?: PassageAttachment;
  readonly scratchText?: string;
  readonly onSettled?: (outcome: ThreadLaunchOutcome) => void;
}

const activeTerminalInput = pageEvent<ActiveTerminalInputDetail>(
  'openknowledge:active-terminal-input',
);

export const subscribeToActiveTerminalInput = activeTerminalInput.subscribe;

export function requestActiveTerminalInput(
  text: string,
  {
    newTab = false,
    submit = false,
    ...options
  }: Partial<Omit<ActiveTerminalInputDetail, 'text'>> = {},
  target: EventTarget = pageTarget(),
): void {
  const input = { text, newTab, submit, target: options.target };
  if (routeNoteWindowActionToMain({ kind: 'active-input', ...input }, target)) return;
  const taken = activeTerminalInput.emit({ ...input, ...options }, target);
  if (taken || options.onSettled === undefined) return;
  toast.show({
    title: submit ? t`Couldn't send your question.` : t`Couldn't add this passage to your draft.`,
    description: t`What you wrote is there when you ask about the same passage again, until you reload.`,
    tone: 'error',
  });
  options.onSettled('failed');
}
