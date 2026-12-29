import { onTestFinished } from 'vitest';

export function recordStatusMessages(within: Element): string[] {
  const messages: string[] = [];
  const observer = new MutationObserver(() => {
    for (const region of within.querySelectorAll('[role="status"], [aria-live]')) {
      if (region.getAttribute('aria-live') === 'off') continue;
      if (region.closest('[inert], [aria-hidden="true"]') !== null) continue;
      if (region.textContent) messages.push(region.textContent);
    }
  });
  observer.observe(within, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return messages;
}
