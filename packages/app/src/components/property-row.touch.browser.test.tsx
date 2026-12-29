import { cleanup } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { CommentedDocProvider } from '@/comments/CommentedDocContext';
import { PropertyCommentButton } from '@/comments/PropertyCommentButton';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FrontmatterRow } from './FrontmatterRow';

vi.mock('@/comments/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/provider')>()),
  useCommentsAvailable: () => true,
}));
vi.mock('@/editor/document-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/document-access')>()),
  useDocumentAccess: () => ({ canEdit: false, canComment: true, writeHold: null }),
}));

const stylesheet = document.createElement('style');

beforeAll(async () => {
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(cleanup);

beforeEach(() => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
});

function declaredType(value: boolean | string) {
  if (typeof value === 'boolean') return 'boolean';
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? 'date' : 'text';
}

function renderRow(
  readOnly: boolean,
  value: boolean | string = true,
  { keyName = 'reviewed', onRemove = () => {} } = {},
) {
  return renderWithI18n(
    <CommentedDocProvider documentPath="notes" docId="doc-1">
      <FrontmatterRow
        keyName={keyName}
        value={value}
        declared={declaredType(value)}
        sortableId={readOnly ? undefined : `${keyName} 0`}
        readOnly={readOnly}
        onCommit={() => {}}
        onChangeType={() => {}}
        onRemove={readOnly ? undefined : onRemove}
        rename={
          readOnly
            ? undefined
            : {
                state: null,
                onBegin: () => {},
                onChangeDraft: () => {},
                onCommit: () => {},
                onCancel: () => {},
              }
        }
        actionSlot={<PropertyCommentButton propertyKey={keyName} />}
      />
    </CommentedDocProvider>,
  );
}

function shownWidth(name: string): number {
  return page.getByRole('button', { name, exact: true }).element().getBoundingClientRect().width;
}

test('a person who can only comment can tap Comment on a property with no control that takes focus', async () => {
  renderRow(true);

  await expect.element(page.getByRole('button', { name: 'Comment on reviewed' })).toBeVisible();
  expect(shownWidth('Comment on reviewed')).toBeGreaterThanOrEqual(24);

  await page.getByRole('button', { name: 'Comment on reviewed' }).click();

  await expect.element(page.getByRole('textbox')).toBeVisible();
});

test('a tap anywhere on a property row that takes edits shows its Comment and Remove controls', async () => {
  renderRow(false);
  expect(shownWidth('Comment on reviewed')).toBeLessThanOrEqual(1);
  expect(shownWidth('Remove reviewed')).toBeLessThanOrEqual(1);

  await page.getByTestId('property-row').click({ position: { x: 1, y: 1 } });

  await expect.poll(() => shownWidth('Comment on reviewed')).toBeGreaterThanOrEqual(24);
  expect(shownWidth('Remove reviewed')).toBeGreaterThanOrEqual(24);
});

test.each([
  { property: 'a date', key: 'due', value: '2027-04-12', control: 'Open date picker for due' },
  { property: 'an address', key: 'site', value: 'https://example.com/ki', control: 'Edit site' },
] as const)(
  '$property stays where it is when its row takes the focus, on a phone and on a tablet',
  async ({ key, value, control }) => {
    for (const width of [380, 1024]) {
      await page.viewport(width, 800);
      const view = renderRow(false, value, { keyName: key });
      const row = page.getByTestId('property-row').element();
      const held = page.getByRole('button', { name: control });
      const place = () => {
        const { x, y } = held.element().getBoundingClientRect();
        return { x, y, height: row.getBoundingClientRect().height };
      };
      const before = place();

      row.focus();
      const remove = page.getByRole('button', { name: `Remove ${key}` });
      await expect.element(remove).toHaveStyle({ opacity: '1', pointerEvents: 'auto' });
      expect(place(), `${width} px`).toEqual(before);
      view.unmount();
    }
  },
);

test('only a row with a control at its end keeps room for its hidden Comment and Remove', async () => {
  await page.viewport(1024, 800);
  const roomBesideTheValue = () => {
    const row = page.getByTestId('property-row').first().element();
    const shown = row.querySelector('[data-slot="property-value"]');
    const end = shown?.getBoundingClientRect().right ?? Number.NaN;
    return Math.round(row.getBoundingClientRect().right - end);
  };
  const words = renderRow(false, 'Kelly Lee');
  expect(roomBesideTheValue()).toBeLessThan(8);
  words.unmount();

  const date = renderRow(false, '2027-04-12');
  expect(roomBesideTheValue()).toBeGreaterThan(80);
  date.unmount();
});

test('on a wide touchscreen the first tap on a date opens its calendar, and the place beside it removes nothing', async () => {
  await page.viewport(1280, 800);
  const onRemove = vi.fn();
  renderRow(false, '2027-04-12', { onRemove });
  await tapElementCenter(page.getByRole('button', { name: 'Remove reviewed' }).element());
  expect(onRemove).not.toHaveBeenCalled();

  const picker = page.getByRole('button', { name: 'Open date picker for reviewed' });
  await tapElementCenter(picker.element());
  const calendar = page.getByRole('dialog', { name: 'reviewed' });
  await expect.element(calendar).toBeVisible();

  await tapElementCenter(picker.element());
  await expect.element(calendar).not.toBeInTheDocument();
  expect(onRemove).not.toHaveBeenCalled();
});
