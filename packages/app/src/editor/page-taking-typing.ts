// precedent #project-scope-as-one-unit app-wide: how to ask the one typing hold of the window; it keeps nothing of a brain.
let hasPageComingUp = (): boolean => false;

export function isPageTakingTyping(): boolean {
  return hasPageComingUp();
}

export function tellWhetherPageTakesTyping(ask: () => boolean): void {
  hasPageComingUp = ask;
}
