import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { fadedEdges } from '../../../tests/foundation/scroll-fade.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { AttachmentGroup } from './base-attachment';

withAppStylesheet();

afterEach(() => {
  cleanup();
  document.documentElement.dir = '';
});

test.each([
  { dir: 'ltr', more: 'right', past: 'left' },
  { dir: 'rtl', more: 'left', past: 'right' },
] as const)(
  'in a $dir page a row that scrolls sideways fades where more of it is',
  async ({ dir, more, past }) => {
    document.documentElement.dir = dir;
    render(
      <div style={{ width: 200 }}>
        <AttachmentGroup data-testid="row">
          <div style={{ flex: 'none', width: 900 }}>Files on this message</div>
        </AttachmentGroup>
      </div>,
    );
    const row = page.getByTestId('row').element();

    await expect.poll(() => fadedEdges(row)).toEqual([more]);

    row.scrollLeft = dir === 'rtl' ? -row.scrollWidth : row.scrollWidth;
    await expect.poll(() => fadedEdges(row)).toEqual([past]);
  },
);

test('a web address, which reads left to right in every language, fades at its right end in a right-to-left page', async () => {
  document.documentElement.dir = 'rtl';
  renderWithI18n(
    <div style={{ width: 120 }}>
      <SettingsUrlValue path="/a-workspace-with-a-very-long-address" copyLabel="Copy link" />
    </div>,
  );
  const address = document.querySelector('[data-settings-url]') ?? expect.unreachable('no address');

  await expect.poll(() => fadedEdges(address)).toEqual(['right']);
});

test('a list keeps its moving fade to itself, so that scrolling it restyles nothing inside', async () => {
  render(
    <div data-testid="list" className="scroll-fade-mask" style={{ height: 100, overflowY: 'auto' }}>
      <div data-testid="rows" style={{ height: 900 }}>
        A long list
      </div>
    </div>,
  );
  const list = page.getByTestId('list').element();
  const rows = page.getByTestId('rows').element();
  const inheritedByRows = () => {
    const values: Record<string, string> = {};
    rows.computedStyleMap().forEach(([value], name) => {
      if (name.startsWith('--')) values[name] = String(value);
    });
    return values;
  };
  await expect.poll(() => fadedEdges(list)).toEqual(['bottom']);
  const atTheTop = inheritedByRows();

  list.scrollTop = 400;
  await expect.poll(() => fadedEdges(list)).toEqual(['top', 'bottom']);

  expect(atTheTop).toHaveProperty(['--scroll-fade-reveal']);
  expect(inheritedByRows()).toEqual(atTheTop);
});
