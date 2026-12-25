import type { SelectionSnapshot } from '@/editor/selection-context';
import type { ThreadLaunchOutcome } from '@/lib/acp/launch-agent-thread';
import type { PassageNote } from '@/lib/acp/passage-attachment';
import { pageEvent, pageTarget } from '@/lib/page-event';

const ASK_AI_BOX_EVENT = 'openknowledge:ask-ai-box';

export interface AskAiAboutSelectionRequest {
  readonly snapshot: SelectionSnapshot;
  readonly note?: PassageNote;
  readonly submit?: boolean;
  readonly onSettled?: (outcome: ThreadLaunchOutcome) => void;
}

export const { emit: requestAskAiAboutSelection, subscribe: subscribeToAskAiAboutSelection } =
  pageEvent<AskAiAboutSelectionRequest>('openknowledge:ask-ai-about-selection');

export function requestAskAiBox(target: EventTarget = pageTarget()): boolean {
  return !target.dispatchEvent(new CustomEvent(ASK_AI_BOX_EVENT, { cancelable: true }));
}

export function subscribeToAskAiBoxRequests(
  onRequest: () => boolean,
  target: EventTarget = pageTarget(),
): () => void {
  const listener = (event: Event) => {
    if (onRequest()) event.preventDefault();
  };
  target.addEventListener(ASK_AI_BOX_EVENT, listener);
  return () => target.removeEventListener(ASK_AI_BOX_EVENT, listener);
}
