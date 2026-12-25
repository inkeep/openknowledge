import { UNINSTALL_FEEDBACK_REASONS } from '@inkeep/openknowledge-core';
import { screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallSurveyScreen } from './UninstallSurveyScreen';

function renderSurvey(accountEmail?: string) {
  const onSend = vi.fn();
  const onSkip = vi.fn();
  renderWithI18n(
    <UninstallSurveyScreen accountEmail={accountEmail} onSend={onSend} onSkip={onSkip} />,
  );
  return { onSend, onSkip };
}

const send = page.getByRole('button', { name: 'Send & continue' });
const reason = (name: string) => page.getByRole('radio', { name });
const followUp = page.getByRole('checkbox', { name: 'Let us follow up by email' });
const email = page.getByRole('textbox', { name: 'Email address' });

test('the survey says where answers go and sends only what the person filled in', async () => {
  const { onSend, onSkip } = renderSurvey();
  expect(
    screen.getByRole('dialog', { name: 'Thanks for giving OpenKnowledge a try.' }),
  ).toHaveAccessibleDescription('What you share is sent to the OpenKnowledge team.');
  const reasons = page
    .getByRole('radiogroup', { name: 'Before you go, mind sharing why?' })
    .getByRole('radio');
  expect(reasons.elements()).toHaveLength(UNINSTALL_FEEDBACK_REASONS.length);
  for (const [index, { label }] of UNINSTALL_FEEDBACK_REASONS.entries())
    expect(reasons.elements()[index]).toHaveAccessibleName(label);

  const note = page.getByRole('textbox', { name: "Anything you'd like to add? (optional)" });
  await note.fill('   ');
  await send.click();
  expect(onSend).toHaveBeenLastCalledWith({});

  await reason('It was missing a feature I needed').click();
  await note.fill('  it lagged ');
  await send.click();
  expect(onSend).toHaveBeenLastCalledWith({ reason: 'missing-feature', note: 'it lagged' });

  await page.getByRole('button', { name: 'Skip' }).click();
  expect(onSkip).toHaveBeenCalledOnce();
  expect(onSend).toHaveBeenCalledTimes(2);
});

test('an email address is asked for and sent only while the person agrees to a follow-up', async () => {
  const { onSend } = renderSurvey();
  expect(email.query()).toBeNull();

  await followUp.click();
  await expect.element(email).toHaveFocus();
  await email.fill('reader@example.test');
  await send.click();
  expect(onSend).toHaveBeenLastCalledWith({ email: 'reader@example.test' });

  await email.fill('reader@');
  await followUp.click();
  await send.click();
  expect(onSend).toHaveBeenLastCalledWith({});
});

test('a signed-in person is not asked for an address, and theirs is sent with an answer but never alone', async () => {
  const { onSend } = renderSurvey('reader@example.test');
  expect(followUp.query()).toBeNull();
  expect(screen.queryByLabelText('Email address')).toBeNull();

  await send.click();
  expect(onSend).toHaveBeenLastCalledWith({});

  await reason('Something else').click();
  await send.click();
  expect(onSend).toHaveBeenLastCalledWith({ reason: 'other', email: 'reader@example.test' });
});
