function firesOneOf(target: EventTarget, ...types: string[]): Promise<void> {
  return new Promise((resolve) => {
    for (const type of types) target.addEventListener(type, () => resolve(), { once: true });
  });
}

export function afterBodyStylesheets(page: Window, start: () => void): void {
  const { document } = page;
  const pending = Array.from(
    document.querySelectorAll<HTMLLinkElement>('body link[rel="stylesheet"]'),
  ).filter(({ sheet }) => !sheet);
  if (document.readyState === 'complete' || pending.length === 0) {
    start();
    return;
  }
  const allSettled = Promise.all(pending.map((link) => firesOneOf(link, 'load', 'error')));
  void Promise.race([allSettled, firesOneOf(page, 'load')]).then(start);
}
