import { onTestFinished, vi } from 'vitest';

export function replaceEachFrameDocumentAfterItOpens() {
  const opened: { frame: HTMLIFrameElement; firstDocument: Document | null }[] = [];
  const append = document.body.append.bind(document.body);
  const spy = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
    const frames = nodes.filter((node) => node instanceof HTMLIFrameElement);
    for (const frame of frames) frame.srcdoc = '<!doctype html>';
    append(...nodes);
    for (const frame of frames) opened.push({ frame, firstDocument: frame.contentDocument });
  });
  onTestFinished(() => spy.mockRestore());
  return opened;
}
