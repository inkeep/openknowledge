import { onTestFinished } from 'vitest';

export function onceInFrame<T>(
  html: string,
  selector: string,
  read: (element: Element, page: Window) => T | Promise<T>,
): Promise<T> {
  const frame = document.createElement('iframe');
  onTestFinished(() => frame.remove());
  const result = new Promise<T>((resolve) => {
    frame.addEventListener('parsing', () => {
      const page = frame.contentWindow;
      if (page === null) return;
      new MutationObserver((_, observer) => {
        const element = page.document.querySelector(selector);
        if (element === null) return;
        observer.disconnect();
        resolve(Promise.try(read, element, page));
      }).observe(page.document, { childList: true, subtree: true });
    });
  });
  frame.srcdoc = `<!doctype html><script>frameElement.dispatchEvent(new Event('parsing'))</script>${html}`;
  document.body.append(frame);
  return result;
}
