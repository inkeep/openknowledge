import { onTestFinished } from 'vitest';

export interface BusyState {
  readonly busy: string | null;
  readonly disabled: string | null;
  readonly label: string | null;
}

export function recordBusyStates(button: HTMLElement): () => readonly BusyState[] {
  const states: BusyState[] = [];
  const observer = new MutationObserver(() => {
    states.push({
      busy: button.getAttribute('aria-busy'),
      disabled: button.getAttribute('aria-disabled'),
      label: button.textContent,
    });
  });
  observer.observe(button, { attributeFilter: ['aria-busy'] });
  onTestFinished(() => observer.disconnect());
  return () => states;
}
