import { pageTarget } from '@/lib/page-event';

const PREFERRED_SESSION_EVENT = 'openknowledge:new-preferred-session';

export function requestPreferredSession(target: EventTarget = pageTarget()): boolean {
  return !target.dispatchEvent(new CustomEvent(PREFERRED_SESSION_EVENT, { cancelable: true }));
}

export function subscribeToPreferredSessionRequests(
  onRequest: () => void,
  target: EventTarget = pageTarget(),
  matches: () => boolean = () => true,
): () => void {
  const listener = (event: Event) => {
    if (event.defaultPrevented || !matches()) return;
    event.preventDefault();
    onRequest();
  };
  target.addEventListener(PREFERRED_SESSION_EVENT, listener);
  return () => target.removeEventListener(PREFERRED_SESSION_EVENT, listener);
}
