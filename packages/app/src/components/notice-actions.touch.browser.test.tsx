import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { toast, toastId } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { showSentReportToast } from './BugReportSendToast';
import { BaseToaster } from './ui/base-toast';

test("a message's text buttons are full-size touch targets on a touch screen", async () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  await act(async () => {
    renderWithI18n(<BaseToaster />);
    toast.show({
      title: 'Upload interrupted',
      lifetime: { kind: 'until-closed' },
      actions: {
        main: { kind: 'retry', onSelect: () => {} },
        others: [
          {
            key: 'help',
            kind: 'external',
            label: 'Read more',
            href: 'https://example.test/uploads',
          },
        ],
      },
    });
    showSentReportToast(toastId('sent-report'), 'OK-1234-ABCD');
  });

  for (const action of [
    page.getByRole('button', { name: 'Copy reference' }),
    page.getByRole('button', { name: 'Try again' }),
    page.getByRole('link', { name: /^Read more/ }),
  ]) {
    await expect.element(action).toBeInTheDocument();
    expect((action.element() as HTMLElement).offsetHeight).toBeGreaterThanOrEqual(40);
  }
});
