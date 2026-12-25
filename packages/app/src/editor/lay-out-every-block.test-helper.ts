import { onTestFinished } from 'vitest';

export function layOutEveryBlock(): void {
  document.documentElement.toggleAttribute('data-text-read-by-line', true);
  onTestFinished(() => document.documentElement.removeAttribute('data-text-read-by-line'));
}
