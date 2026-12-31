import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { fadeLengths } from '../../tests/foundation/scroll-fade.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const PARAGRAPH = 'Reading continues through this section. '.repeat(12).trim();
const SECTIONS = 40;
const LONG_PAGE = [
  '---\ntitle: Long page\n---',
  '```yaml\n# Section 99\n```',
  ...Array.from(
    { length: SECTIONS },
    (_, index) => `## Section ${index + 1}\n\n${PARAGRAPH}\n\n${PARAGRAPH}`,
  ),
  PARAGRAPH,
  PARAGRAPH,
  PARAGRAPH,
].join('\n\n');

const SETTLES = { timeout: 10_000 };

const outline = page.getByRole('navigation', { name: 'Document outline' });
const outlineRow = (name: string) => outline.getByRole('button', { name, exact: true });

function element(selector: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find((candidate) =>
    candidate.checkVisibility({ visibilityProperty: true }),
  );
  if (found === undefined) throw new Error(`${selector} is not on screen`);
  return found;
}

const openPage = () => element('[data-testid="editor-scroll-container"]');
const outlinePanel = () => element('#panel-outline [data-slot="panel-body"]');

function headingAtTop(): string | undefined {
  const view = openPage().getBoundingClientRect();
  return [...openPage().querySelectorAll('h2, .cm-line')]
    .find((candidate) => {
      const box = candidate.getBoundingClientRect();
      if (box.top < view.top - 1 || box.top > view.top + 10) return false;
      const seen = document.elementFromPoint(box.left + 20, box.top + box.height / 2);
      return candidate.contains(seen);
    })
    ?.textContent?.replace('## ', '');
}

function currentRow() {
  const [row, ...more] = outline.element().querySelectorAll('button[aria-current="location"]');
  if (row === undefined || more.length > 0) return { name: null, clear: false };
  const panel = outlinePanel();
  const view = panel.getBoundingClientRect();
  const { top: topFade = 0, bottom: bottomFade = 0 } = fadeLengths(
    getComputedStyle(panel).maskImage,
  );
  const box = row.getBoundingClientRect();
  return {
    name: row.textContent,
    clear: box.top >= view.top + topFade && box.bottom <= view.bottom - bottomFade,
  };
}

const reading = () => ({ top: headingAtTop(), row: currentRow(), address: location.hash });

test.for(['visual', 'Markdown'] as const)(
  'the outline takes the reader to a section, marks it and follows the page in the %s editor',
  async (mode) => {
    await openPaneWindow({
      viewport: { width: 1440, height: 850 },
      documents: ['long.md'],
      documentText: () => LONG_PAGE,
    });
    await page.getByRole('treeitem', { name: 'long.md', exact: true }).dblClick();
    await expect.element(outlineRow('Section 1')).toHaveAttribute('aria-current', 'location');
    const at = (name: string) => ({
      top: name,
      row: { name, clear: true },
      address: `#/long.md#${name.toLowerCase().replace(' ', '-')}`,
    });
    if (mode === 'Markdown') {
      await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
      await outlineRow('Section 1').click();
      await expect.poll(reading, SETTLES).toEqual(at('Section 1'));
    }
    const tabs = () => document.querySelectorAll('[data-editor-tab-sortable]').length;
    const tabsBefore = tabs();
    const editor = page.getByRole('textbox', {
      name: mode === 'visual' ? 'Page content' : 'Markdown source',
    });
    editor.element().focus();
    await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{/Shift}');
    const reader = () => ({
      scroll: openPage().scrollTop,
      address: location.href,
      step: window.navigation.currentEntry?.key,
      selected: getSelection()?.toString().length,
      typesIn: document.activeElement === editor.element(),
    });
    const before = reader();
    expect(before.selected).toBeGreaterThan(0);
    expect(before.typesIn).toBe(true);
    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

    await userEvent.wheel(outlinePanel(), { delta: { y: 20000 } });
    await expect.poll(currentRow, SETTLES).toEqual({ name: 'Section 1', clear: false });
    await outlineRow('Copy link to Section 30').click();
    await expect.poll(() => copied.mock.lastCall?.[0], SETTLES).toMatch(/\/long\.md#section-30$/);
    expect(currentRow()).toEqual({ name: 'Section 1', clear: false });
    expect(reader()).toEqual(before);
    if (mode === 'visual') {
      await userEvent.hover(element('h2'));
      await userEvent.click(element('h2 .ok-heading-link'));
      await expect.poll(() => copied.mock.lastCall?.[0], SETTLES).toMatch(/\/long\.md#section-1$/);
      await expect.poll(reader, SETTLES).toEqual({ ...before, selected: 0, typesIn: false });
      expect(document.activeElement).toBe(openPage());
    }

    await outlineRow('Section 30').click();
    await expect.poll(reading, SETTLES).toEqual(at('Section 30'));
    if (mode === 'Markdown') {
      expect(element('.cm-activeLine').textContent).toBe('## Section 30');
    }
    await outlineRow('Section 12').click();
    await expect.poll(reading, SETTLES).toEqual(at('Section 12'));
    const { step } = reader();
    expect(step).not.toBe(before.step);
    await outlineRow('Section 12').click();
    expect(reader().step).toBe(step);
    history.back();
    await expect.poll(reading, SETTLES).toEqual(at('Section 30'));
    history.forward();
    await expect.poll(reading, SETTLES).toEqual(at('Section 12'));
    expect(tabs()).toBe(tabsBefore);

    await userEvent.wheel(openPage(), { delta: { y: 20000 } });
    await expect.poll(currentRow, SETTLES).toEqual({ name: `Section ${SECTIONS}`, clear: true });
    await userEvent.wheel(openPage(), { delta: { y: -20000 } });
    await expect.poll(currentRow, SETTLES).toEqual({ name: 'Section 1', clear: true });
    expect(reader()).toMatchObject({ step, address: expect.stringMatching(/#section-12$/) });
  },
);
