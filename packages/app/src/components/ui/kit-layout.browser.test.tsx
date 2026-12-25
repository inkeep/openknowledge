import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { fadedEdges } from '../../../tests/foundation/scroll-fade.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { AttachmentGroup } from './base-attachment';
import { Button } from './base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './base-dropdown-menu';
import { PaneCard } from './pane-card';
import { Panel, PanelBody, PanelFooter } from './panel';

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

function atItsCenter(element: Element) {
  const box = element.getBoundingClientRect();
  return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
}

test("a panel's items scroll and its footer stays in reach below them", () => {
  render(
    <Panel style={{ height: 120 }}>
      <PanelBody data-testid="items">
        <p style={{ height: 300 }}>items</p>
      </PanelBody>
      <PanelFooter>
        <button type="button">Send</button>
      </PanelFooter>
    </Panel>,
  );
  const items = screen.getByTestId('items');
  const send = screen.getByRole('button', { name: 'Send' });
  const resting = send.getBoundingClientRect().top;
  expect(resting).toBeLessThan(120);
  expect(atItsCenter(send)).toBe(send);

  items.scrollTop = items.scrollHeight;

  expect(items.scrollTop).toBeGreaterThan(0);
  expect(send.getBoundingClientRect().top).toBe(resting);
  expect(atItsCenter(send)).toBe(send);
});

test.each(['row', 'column'] as const)(
  'in a %s a pane takes the room it is given, whatever the size of the page under its bar',
  (flexDirection) => {
    render(
      <div style={{ display: 'flex', flexDirection, width: 300, height: 200 }}>
        <PaneCard pane="editor">
          <div style={{ flex: 'none', height: 44 }}>Bar</div>
          <div style={{ flex: 'none', width: 900, height: 900 }}>Page</div>
        </PaneCard>
      </div>,
    );
    const bar = screen.getByText('Bar');
    const { width, height } = bar.parentElement?.getBoundingClientRect() ?? {};
    expect([width, height]).toEqual([300, 200]);
    expect(screen.getByText('Page').getBoundingClientRect().top).toBe(
      bar.getBoundingClientRect().bottom,
    );
  },
);

test('what lies below the fold of a pane does not show over what is beside it, and revealing it leaves the pane where it was', () => {
  render(
    <div data-testid="beside" style={{ height: 640 }}>
      <PaneCard pane="editor" style={{ height: 200 }}>
        <div className="h-11 shrink-0">Tabs</div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div style={{ height: 600 }}>Body</div>
        </div>
        <div style={{ height: 400, flexShrink: 0 }}>
          <button type="button" style={{ marginTop: 360 }}>
            Thread card
          </button>
        </div>
      </PaneCard>
    </div>,
  );
  const beside = screen.getByTestId('beside');
  const card = screen.getByText('Tabs').parentElement;
  if (!card) throw new Error('no pane card rendered');

  const thread = screen.getByRole('button', { name: 'Thread card' });
  expect(thread.getBoundingClientRect().top).toBeGreaterThan(card.getBoundingClientRect().bottom);
  expect(card.scrollHeight).toBeGreaterThan(card.clientHeight);
  expect(atItsCenter(thread)).toBe(beside);
  thread.scrollIntoView({ block: 'center' });

  expect(card.scrollTop).toBe(0);
});

test('in the dark theme a pane can still be pressed, and it keeps what is mounted in it when it turns from a card into a flat one', () => {
  document.documentElement.classList.add('dark');
  const pane = (variant: 'card' | 'flat') => (
    <PaneCard pane="editor" variant={variant}>
      <textarea aria-label="Draft" defaultValue="" />
    </PaneCard>
  );
  const view = render(pane('card'));
  const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
  expect(atItsCenter(draft)).toBe(draft);
  draft.value = 'Half a sentence';

  view.rerender(pane('flat'));

  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(draft);
  expect(draft).toHaveValue('Half a sentence');
});

test('opening a submenu from the keyboard does not scroll a page that fills the window', async () => {
  renderWithI18n(
    <div className="h-screen">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button />}>Settings</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Model</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Sonnet</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>,
  );
  screen.getByRole('button', { name: 'Settings' }).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(screen.getByRole('menuitem', { name: 'Model' })).toHaveFocus();
  const pageScrolled = vi.fn();
  document.addEventListener('scroll', pageScrolled);
  onTestFinished(() => document.removeEventListener('scroll', pageScrolled));

  await userEvent.keyboard('{ArrowRight}');
  await expect.element(screen.getByRole('menuitem', { name: 'Sonnet' })).toHaveFocus();
  await settleAnimations();

  expect(pageScrolled).not.toHaveBeenCalled();
});
