import { screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { preferMotion } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Attachment, AttachmentContent, AttachmentTitle } from './base-attachment';
import { Spinner } from './spinner';

test('a spinner turns and a file being uploaded or read shimmers, and both stand still for someone who asked for less motion', async () => {
  await preferMotion('no-preference');
  renderWithI18n(
    <>
      <Spinner aria-label="Loading" />
      {(['uploading', 'processing', 'done'] as const).map((state) => (
        <Attachment key={state} state={state}>
          <AttachmentContent>
            <AttachmentTitle>{state}.txt</AttachmentTitle>
          </AttachmentContent>
        </Attachment>
      ))}
    </>,
  );
  const spinner = screen.getByRole('status');
  const working = [screen.getByText('uploading.txt'), screen.getByText('processing.txt')];
  const animations = () =>
    [spinner, ...working, screen.getByText('done.txt')].map((part) => part.getAnimations().length);
  expect(animations()).toEqual([1, 1, 1, 0]);

  await preferMotion('reduce');

  expect(animations()).toEqual([0, 0, 0, 0]);
  for (const title of working)
    expect(
      getComputedStyle(title).webkitTextFillColor,
      'a title that is still there to read',
    ).not.toBe('rgba(0, 0, 0, 0)');
});
