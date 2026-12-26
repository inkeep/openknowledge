import { onTestFinished } from 'vitest';

export function recordChatSpeech(): () => readonly string[] {
  window.focus();
  const heard: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const { target, addedNodes } of records)
      for (const node of addedNodes)
        if (
          node instanceof Text &&
          target instanceof Element &&
          target.closest('[data-testid="chat-announcements"]') !== null
        )
          heard.push(node.data);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => [...heard];
}
