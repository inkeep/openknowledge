import { I18nProvider } from '@lingui/react';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import { SettingsReadOnlyRow } from './settings-action-row';
import { SettingsUrlValue } from './settings-url-value';

const PATH = '/acme/product-specs/mcp';
const COPY_LABEL = 'Copy MCP address';
const ORIGIN = 'https://app.openknowledge.com';
const LONG_PATH = '8e6d1587-afc7-4408-8570-a34a5c177d9b';
const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

function fitsOnOneLine(element: Element) {
  const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
  return element.getBoundingClientRect().height < lineHeight * 1.5;
}

afterEach(() => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

describe('SettingsUrlValue', () => {
  test.each([
    {
      origin: 'https://app.openknowledge.com',
      address: 'https://app.openknowledge.com/acme/product-specs/mcp',
      shownAddress: 'app.openknowledge.com/acme/product-specs/mcp',
    },
    {
      origin: 'http://127.0.0.1:4100',
      address: 'http://127.0.0.1:4100/acme/product-specs/mcp',
      shownAddress: '127.0.0.1:4100/acme/product-specs/mcp',
    },
  ])(
    '$origin displays the host and path and selects and copies the full address',
    async ({ origin, address, shownAddress }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(document, 'execCommand').mockReturnValue(false);
      const write = vi
        .spyOn(navigator.clipboard, 'writeText')
        .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
      render(
        <I18nProvider i18n={i18n}>
          <div className="w-[36rem] p-8">
            <SettingsUrlValue path={PATH} copyLabel={COPY_LABEL} origin={origin} />
          </div>
        </I18nProvider>,
      );
      const copy = screen.getByRole('button', { name: COPY_LABEL });
      const status = screen.getByRole('status');
      const value = screen.getByTitle(shownAddress);
      expect(value).toBeVisible();
      expect(value.textContent).toBe(shownAddress);

      await userEvent.click(copy);

      await vi.waitFor(() => expect(status).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
      expect(write).toHaveBeenLastCalledWith(address);
      expect(window.getSelection()?.toString()).toBe(address);

      write.mockClear();
      write.mockResolvedValue();
      await userEvent.click(copy);

      await vi.waitFor(() => expect(status).toHaveTextContent('Copied'));
      expect(write).toHaveBeenLastCalledWith(address);
      expect(value.textContent).toBe(shownAddress);
    },
  );

  function renderUrlRow(path: string, width: 'w-[45rem]' | 'w-80') {
    render(
      <I18nProvider i18n={i18n}>
        <div data-testid="frame" className={width}>
          <SettingsReadOnlyRow
            entry={null}
            label="URL"
            description="To change it, contact support@openknowledge.com"
          >
            <SettingsUrlValue path={path} copyLabel="Copy workspace URL" origin={ORIGIN} />
          </SettingsReadOnlyRow>
        </div>
      </I18nProvider>,
    );
    const value = screen.getByTitle(`app.openknowledge.com/${path}`);
    const scrollArea = value.closest<HTMLElement>('[data-settings-url]');
    if (scrollArea === null) throw new Error('the URL value is missing its scroll area');
    const help = screen.getByText('To change it, contact support@openknowledge.com');
    const frame = screen.getByTestId('frame').getBoundingClientRect();
    return { value, scrollArea, help, frame };
  }

  async function useDesktopViewport() {
    const viewport = { width: innerWidth, height: innerHeight };
    onTestFinished(() => page.viewport(viewport.width, viewport.height));
    await page.viewport(900, 600);
  }

  test('at sm and above a URL that fits beside the label and its help text stays on the same line', async () => {
    await useDesktopViewport();
    const { scrollArea, help } = renderUrlRow('mcp', 'w-[45rem]');

    expect(scrollArea.getBoundingClientRect().top).toBeLessThan(
      help.getBoundingClientRect().bottom,
    );
    expect(fitsOnOneLine(help)).toBe(true);
  });

  test('at sm and above a URL too long to sit beside the help text moves below it, whole and on one line', async () => {
    await useDesktopViewport();
    const { value, scrollArea, help } = renderUrlRow(LONG_PATH, 'w-[45rem]');

    expect(scrollArea.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      help.getBoundingClientRect().bottom,
    );
    expect(fitsOnOneLine(help)).toBe(true);
    expect(fitsOnOneLine(value)).toBe(true);
    expect(scrollArea.scrollWidth).toBeLessThanOrEqual(scrollArea.clientWidth);
  });

  test('in a narrow row a long URL stays on one line within the row and scrolls from the keyboard', async () => {
    const { value, scrollArea, frame } = renderUrlRow(LONG_PATH, 'w-80');
    const area = scrollArea.getBoundingClientRect();

    expect(fitsOnOneLine(value)).toBe(true);
    expect(scrollArea.scrollWidth).toBeGreaterThan(scrollArea.clientWidth);
    expect(area.left).toBeGreaterThanOrEqual(frame.left);
    expect(area.right).toBeLessThanOrEqual(frame.right);
    expect(scrollArea.scrollLeft).toBe(0);

    await userEvent.tab();
    expect(scrollArea).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');

    await expect.poll(() => scrollArea.scrollLeft).toBeGreaterThan(0);
  });
});
