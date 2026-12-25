import { onTestFinished } from 'vitest';
import { PROACTIVE_CARDS_STORAGE_NAME } from '@/lib/proactive-cards-store';

export function seedProactiveCards(state: object): void {
  localStorage.setItem(PROACTIVE_CARDS_STORAGE_NAME, JSON.stringify(state));
  onTestFinished(() => localStorage.removeItem(PROACTIVE_CARDS_STORAGE_NAME));
}

export function storedProactiveCards(): { doneAt?: Record<string, number | null> } {
  return JSON.parse(localStorage.getItem(PROACTIVE_CARDS_STORAGE_NAME) ?? '{}');
}

export function cornerCardCount(): number | undefined {
  return document.querySelector('[data-testid="corner-card-stack-column"]')?.childElementCount;
}
