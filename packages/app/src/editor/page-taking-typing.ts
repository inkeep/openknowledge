// precedent #project-scope-as-one-unit app-wide: how to ask the one typing hold of the window; it keeps nothing of a brain.
let pageComingUp = (): number | null => null;
// precedent #project-scope-as-one-unit app-wide: the number of one typing hold, never given twice in a window; it keeps nothing of a brain.
let pageBeforeChat: number | null = null;

export function isPageTakingTyping(): boolean {
  return pageComingUp() !== null;
}

export function askForChat(): void {
  pageBeforeChat = pageComingUp();
}

export function pageKeepsKeyboardFromChat(): boolean {
  const page = pageComingUp();
  return page !== null && page !== pageBeforeChat;
}

export function tellWhichPageTakesTyping(ask: () => number | null): void {
  pageComingUp = ask;
}
