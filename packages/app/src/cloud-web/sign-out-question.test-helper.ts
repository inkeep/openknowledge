import { expect } from 'vitest';
import { page } from 'vitest/browser';

export function unsentCommentsQuestion() {
  return page.getByRole('alertdialog', {
    name: 'Sign out and delete any unsent comments?',
    exact: true,
  });
}

export async function answerUnsentCommentsQuestion(
  answer: 'Stay signed in' | 'Sign out',
): Promise<void> {
  const question = unsentCommentsQuestion();
  await expect.element(question).toBeVisible();
  await question.getByRole('button', { name: answer, exact: true }).click();
}
