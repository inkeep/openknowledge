import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  __resetRenameInputAffordanceForTesting,
  applyRenameInputAffordance,
  FILE_TREE_RENAME_INPUT_CSS,
  OK_RENAMING_ATTR,
} from './file-tree-rename-chip';

let fixture: HTMLDivElement;

beforeEach(() => {
  fixture = document.createElement('div');
  document.body.appendChild(fixture);
});

afterEach(() => {
  fixture.remove();
  __resetRenameInputAffordanceForTesting();
});

interface PierreRenameRowInit {
  path: string;
  initialValue: string;
}

function buildPierreRenameRow(init: PierreRenameRowInit): {
  row: HTMLElement;
  input: HTMLInputElement;
} {
  const row = document.createElement('div');
  row.setAttribute('data-type', 'item');
  row.setAttribute('data-item-path', init.path);

  const icon = document.createElement('div');
  icon.setAttribute('data-item-section', 'icon');
  row.appendChild(icon);

  const content = document.createElement('div');
  content.setAttribute('data-item-section', 'content');
  row.appendChild(content);

  const input = document.createElement('input');
  input.setAttribute('data-item-rename-input', 'true');
  input.setAttribute('aria-label', `Rename ${init.path}`);
  input.value = init.initialValue;
  content.appendChild(input);

  const decoration = document.createElement('div');
  decoration.setAttribute('data-item-section', 'decoration');
  decoration.style.display = 'none';
  row.appendChild(decoration);

  const action = document.createElement('div');
  action.setAttribute('data-item-section', 'action');
  action.style.display = 'none';
  row.appendChild(action);

  fixture.appendChild(row);
  return { row, input };
}

test.each([
  { path: 'AGENTS.md', name: 'AGENTS.md', selected: 'AGENTS' },
  { path: 'notes/ideas.mdx', name: 'ideas.mdx', selected: 'ideas' },
  { path: '.mcp.json', name: '.mcp.json', selected: '.mcp' },
  { path: 'Makefile', name: 'Makefile', selected: 'Makefile' },
])('renaming $path selects $selected and leaves the name whole', ({ path, name, selected }) => {
  const { input } = buildPierreRenameRow({ path, initialValue: name });

  applyRenameInputAffordance(document);

  expect(input.value).toBe(name);
  expect(input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)).toBe(selected);
});

test('renaming a folder keeps its whole name selected, also with a dot in it', () => {
  const { input } = buildPierreRenameRow({ path: 'release-1.2/', initialValue: 'release-1.2' });
  input.select();

  applyRenameInputAffordance(document);

  expect(input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)).toBe('release-1.2');
});

describe('applyRenameInputAffordance — overlay marker for symptom 2 (icon-flash bridge)', () => {
  test('rename-input mount does not stamp the row, avoiding a duplicate markdown icon', () => {
    const { row } = buildPierreRenameRow({
      path: 'AGENTS.md',
      initialValue: 'AGENTS.md',
    });
    applyRenameInputAffordance(document);

    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });

  test('non-markdown asset renames never stamp the overlay marker', () => {
    const { row, input } = buildPierreRenameRow({
      path: '.mcp.json',
      initialValue: '.mcp.json',
    });
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    input.remove();
    row.setAttribute('data-item-path', '.mcp');
    row.setAttribute('data-item-selected', 'true');
    applyRenameInputAffordance(document);

    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });

  test('after Pierre commits — selected extensionless row gets the marker reapplied', () => {
    const { row, input } = buildPierreRenameRow({
      path: 'AGENTS.md',
      initialValue: 'AGENTS.md',
    });
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    input.remove();
    row.setAttribute('data-item-path', 'AGENTS-RENAMED');
    row.setAttribute('data-item-selected', 'true');
    row.removeAttribute(OK_RENAMING_ATTR);

    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBe('.md');
  });

  test('legitimate extensionless files NEVER pick up the marker mid-rename', () => {
    const licenseRow = document.createElement('div');
    licenseRow.setAttribute('data-type', 'item');
    licenseRow.setAttribute('data-item-path', 'LICENSE');
    fixture.appendChild(licenseRow);

    const { row: renamedRow, input } = buildPierreRenameRow({
      path: 'docs/photo.md',
      initialValue: 'docs/photo.md',
    });
    applyRenameInputAffordance(document);

    input.remove();

    applyRenameInputAffordance(document);
    expect(licenseRow.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    renamedRow.setAttribute('data-item-path', 'docs/photo-renamed');
    renamedRow.setAttribute('data-item-selected', 'true');
    renamedRow.removeAttribute(OK_RENAMING_ATTR);

    applyRenameInputAffordance(document);

    expect(renamedRow.getAttribute(OK_RENAMING_ATTR)).toBe('.md');
    expect(licenseRow.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });

  test('a new file named Makefile keeps its own icon', () => {
    const { row, input } = buildPierreRenameRow({
      path: 'Untitled.md',
      initialValue: 'Untitled.md',
    });
    applyRenameInputAffordance(document);

    input.remove();
    row.setAttribute('data-item-path', 'tools/Makefile');
    row.setAttribute('data-item-selected', 'true');
    applyRenameInputAffordance(document);

    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });

  test('disk-truth refresh — marker is dropped once the path includes the saved extension', () => {
    const { row, input } = buildPierreRenameRow({
      path: 'AGENTS.md',
      initialValue: 'AGENTS.md',
    });
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    input.remove();
    row.setAttribute('data-item-path', 'AGENTS-RENAMED');
    row.setAttribute('data-item-selected', 'true');
    row.removeAttribute(OK_RENAMING_ATTR);
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBe('.md');

    row.setAttribute('data-item-path', 'AGENTS-RENAMED.md');
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });

  test('row recycled to an unrelated file (different extension) — marker is dropped', () => {
    const { row, input } = buildPierreRenameRow({
      path: 'AGENTS.md',
      initialValue: 'AGENTS.md',
    });
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    input.remove();
    row.setAttribute('data-item-path', 'images/cat.jpg');
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });

  test('post-settle: module-level activeRenameExt is cleared (LICENSE selected later gets no marker)', () => {
    const { row, input } = buildPierreRenameRow({
      path: 'AGENTS.md',
      initialValue: 'AGENTS.md',
    });
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    input.remove();
    row.setAttribute('data-item-path', 'AGENTS-RENAMED.md');
    applyRenameInputAffordance(document);
    expect(row.getAttribute(OK_RENAMING_ATTR)).toBeNull();

    const licenseRow = document.createElement('div');
    licenseRow.setAttribute('data-type', 'item');
    licenseRow.setAttribute('data-item-path', 'LICENSE');
    licenseRow.setAttribute('data-item-selected', 'true');
    fixture.appendChild(licenseRow);

    applyRenameInputAffordance(document);
    expect(licenseRow.getAttribute(OK_RENAMING_ATTR)).toBeNull();
  });
});

test('a rename in another brain cannot cover the selected file icon with a Markdown icon', () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  switchBrainScope({ brainPath: '/this-device/0195ca00-0000-7000-8000-000000000001' });
  buildPierreRenameRow({ path: 'notes.md', initialValue: 'notes.md' });
  applyRenameInputAffordance(fixture);
  fixture.replaceChildren();

  switchBrainScope({ brainPath: '/this-device/0195ca00-0000-7000-8000-000000000002' });
  const style = document.createElement('style');
  style.textContent = FILE_TREE_RENAME_INPUT_CSS;
  fixture.append(style);
  const { row } = buildPierreRenameRow({ path: 'LICENSE', initialValue: 'LICENSE' });
  row.dataset.itemSelected = 'true';
  const icon = row.querySelector('[data-item-section="icon"]') ?? expect.unreachable();
  const glyph = document.createElement('span');
  glyph.textContent = '📄';
  glyph.dataset.iconToken = 'default';
  icon.append(glyph);
  applyRenameInputAffordance(fixture);
  expect(getComputedStyle(glyph).visibility).toBe('visible');
});
