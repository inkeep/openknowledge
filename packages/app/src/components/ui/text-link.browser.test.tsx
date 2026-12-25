import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { TextLink } from './text-link';

afterEach(() => {
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
});

describe('TextLink', () => {
  test('external links route left-click and middle-click through desktop openExternal without hijacking right-click', async () => {
    const openExternal = vi.fn(async (_url: string) => undefined);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { shell: { openExternal } },
    });

    renderWithI18n(
      <TextLink href="https://openknowledge.com/docs/plugins/slidev" external>
        Learn more
      </TextLink>,
    );

    const link = screen.getByRole('link', { name: 'Learn more' });
    expect(link).toHaveAccessibleDescription('Opens in your browser');

    await userEvent.click(link);
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenLastCalledWith('https://openknowledge.com/docs/plugins/slidev');

    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    expect(openExternal).toHaveBeenCalledTimes(2);

    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 }));
    expect(openExternal).toHaveBeenCalledTimes(2);
  });

  test('newTab links show the new-tab affordance without calling desktop openExternal', () => {
    const openExternal = vi.fn(async (_url: string) => undefined);
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { shell: { openExternal } },
    });

    const preventNavigationAfterBubbling = (event: Event) => event.preventDefault();
    document.addEventListener('click', preventNavigationAfterBubbling);
    try {
      renderWithI18n(
        <>
          <TextLink href="/acme/docs/#/Pricing" newTab>
            Pricing notes
          </TextLink>
          <TextLink href="https://openknowledge.com/docs/plugins/slidev" external>
            External control
          </TextLink>
        </>,
      );

      const newTabLink = screen.getByRole('link', { name: 'Pricing notes' });
      const externalControl = screen.getByRole('link', { name: 'External control' });
      expect(newTabLink.getAttribute('target')).toBe('_blank');
      expect(newTabLink.getAttribute('rel')).toBe('noopener noreferrer');
      expect(newTabLink.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
      expect(newTabLink).toHaveAccessibleDescription('Opens in a new tab');

      fireEvent.click(newTabLink);
      expect(openExternal).not.toHaveBeenCalled();

      fireEvent.click(externalControl);
      expect(openExternal).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('click', preventNavigationAfterBubbling);
    }
  });

  test('a link that opens elsewhere says so, also inside an open dialog, and gives the new page no way back', async () => {
    renderWithI18n(
      <Dialog open onOpenChange={() => undefined}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Info</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p>
              Read the{' '}
              <TextLink href="https://openknowledge.com/legal/self-serve-terms" external>
                Self-Serve Terms
              </TextLink>
              .
            </p>
            <TextLink href="/help">Help</TextLink>
          </DialogBody>
        </DialogContent>
      </Dialog>,
    );

    const link = await screen.findByRole('link', { name: 'Self-Serve Terms' });
    expect(link).toHaveAccessibleDescription('Opens in a new tab');
    expect(screen.getByText('Opens in a new tab')).not.toBeVisible();
    expect(link.querySelector('svg')).toBeVisible();
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link.closest('p')?.textContent).toBe('Read the Self-Serve Terms.');
    const help = screen.getByRole('link', { name: 'Help' });
    expect(help.getAttribute('target')).toBeNull();
    expect(help.querySelector('svg')).toBeNull();
    for (const { textDecorationLine } of [link, help].map((element) => getComputedStyle(element)))
      expect(textDecorationLine, 'a link has the color of the text around it').toBe('underline');
    expect(help).not.toHaveAccessibleDescription();
  });
});
