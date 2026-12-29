import { act } from '@testing-library/react';
import { vi } from 'vitest';

const OUTLINE_PAUSE_MS = 300;

function nextAnswer(whileReading: () => void = () => {}): Promise<void> {
  return new Promise((resolve) => {
    const asked = vi.spyOn(Worker.prototype, 'postMessage');
    asked.mockImplementation(function (this: Worker, question: unknown) {
      asked.mockRestore();
      this.addEventListener('message', () => resolve(), { once: true });
      this.postMessage(question);
      whileReading();
    });
  });
}

export async function outlineCatchesUp({
  whileReading,
}: {
  whileReading?: () => void;
} = {}): Promise<void> {
  await act(async () => {
    const answered = nextAnswer(whileReading);
    await vi.advanceTimersByTimeAsync(OUTLINE_PAUSE_MS);
    await answered;
  });
}

export async function outlineFollows(edit: () => void): Promise<void> {
  await act(async () => {
    const answered = nextAnswer();
    edit();
    await answered;
  });
}
