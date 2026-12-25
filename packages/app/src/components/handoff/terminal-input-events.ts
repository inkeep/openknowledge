import type { ThreadLaunchOutcome } from '@/lib/acp/launch-agent-thread';
import type { PassageAttachment } from '@/lib/acp/passage-attachment';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';
import { pageEvent, pageTarget } from '@/lib/page-event';

export interface ActiveTerminalInputDetail {
  readonly text: string;
  readonly newTab: boolean;
  readonly submit: boolean;
  readonly target?: 'agents';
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
  activeTerminalInput.emit({ ...input, ...options }, target);
}
