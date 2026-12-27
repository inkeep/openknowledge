import { gotoLine, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { EditorView, keymap } from '@codemirror/view';
import { Popover } from '@visimer/dom';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { okCmTheme } from '@/editor/extensions/cm-theme';
import {
  applyTheme,
  DEFAULT_THEME_CASES,
  THEME_CASES,
} from '../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../tests/foundation/theme-contrast.test-helper';

afterEach(() => {
  delete document.documentElement.dataset.colorTheme;
  document.documentElement.classList.remove('dark');
});

function host(className = ''): HTMLElement {
  const element = document.createElement('div');
  element.className = className;
  document.body.append(element);
  onTestFinished(() => element.remove());
  return element;
}

function find(root: Element, selector: string): Element {
  const element = root.querySelector(selector);
  if (element === null) throw new Error(`Nothing matches ${selector}`);
  return element;
}

function expectReadable(element: Element, name: string): void {
  const { ratio, foreground, background } = textMeasurement(element);
  expect
    .soft(ratio, `${name}: ${foreground} on ${JSON.stringify(background)}`)
    .toBeGreaterThanOrEqual(4.5);
}

test('the search and go-to-line panels of a code editor show which field has the focus in every theme, and are readable in the default ones', () => {
  for (const theme of THEME_CASES) {
    applyTheme(theme);
    const view = new EditorView({
      doc: 'first line\nsecond line\n',
      extensions: [okCmTheme({ dark: theme.kind === 'dark' }), search(), keymap.of(searchKeymap)],
      parent: host(),
    });
    onTestFinished(() => view.destroy());
    openSearchPanel(view);
    gotoLine(view);

    const goToLine = find(view.dom, '.cm-dialog .cm-textfield');
    const findText = find(view.dom, '.cm-search .cm-textfield');
    const buttons = [...view.dom.querySelectorAll('.cm-panels .cm-button')];
    expect(buttons.length).toBeGreaterThan(1);
    expect(buttons).toContain(find(view.dom, '.cm-dialog .cm-button'));
    if (theme.id === 'default')
      for (const control of [...buttons, goToLine, findText])
        expectReadable(control, `${theme.kind} ${control.textContent || 'field'}`);
    expect(document.activeElement).toBe(goToLine);
    const edgeOf = (field: Element) => getComputedStyle(field).borderTopColor;
    expect(edgeOf(goToLine), `${theme.id} ${theme.kind}`).not.toBe(edgeOf(findText));
  }
});

test('the buttons over a diagram being edited are readable in the default themes', () => {
  for (const theme of DEFAULT_THEME_CASES) {
    applyTheme(theme);
    const canvas = host('ok-mermaid-svg mw-canvas');
    const overlay = document.createElement('div');
    canvas.append(overlay);
    const plus = document.createElement('button');
    plus.className = 'mw-lifeline-plus';
    plus.textContent = '+';
    overlay.append(plus);
    new Popover(overlay).show(new DOMRect(0, 0, 10, 10), [
      { title: 'Active choice', glyph: 'A', active: true },
      { title: 'Delete', glyph: 'D', danger: true },
    ]);

    const choices = [...canvas.querySelectorAll('.mw-popover-btn')];
    expect(choices.map(({ textContent }) => textContent)).toEqual(['A', 'D']);
    for (const button of [plus, ...choices])
      expectReadable(button, `${theme.kind} ${button.textContent}`);
  }
});
