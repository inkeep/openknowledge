// precedent #project-scope-as-one-unit app-wide: the answer comes from the thread clients the window agent panel holds across a brain switch.
let holdsChat: (threadId: string) => boolean = () => false;
const releaseListeners = new Set<(released: (threadId: string) => boolean) => void>();

export function isChatHeldAcrossBrains(threadId: string): boolean {
  return holdsChat(threadId);
}

export function answerWhichChatsAreHeld(answer: (threadId: string) => boolean): void {
  holdsChat = answer;
}

export function onHeldChatsReleased(
  listener: (released: (threadId: string) => boolean) => void,
): () => void {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}

export function announceHeldChatsReleased(wasHeld: (threadId: string) => boolean): void {
  const released = (threadId: string) => wasHeld(threadId) && !holdsChat(threadId);
  for (const listener of releaseListeners) listener(released);
}
