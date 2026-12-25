import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { announceSkillImport } from './skill-import-toast';

const tray = page.getByRole('region', { name: 'Notifications', exact: true });

async function mountToaster() {
  await act(async () => {
    renderWithI18n(<BaseToaster />);
  });
}

test('a skill upload shows its name and each warning as separate notices', async () => {
  await mountToaster();

  act(() => {
    announceSkillImport('upload', {
      name: 'release-notes',
      warnings: ['Some frontmatter keys were omitted.', 'The upstream copy is unchanged.'],
    });
  });

  await expect
    .element(tray.getByRole('dialog', { name: 'Uploaded release-notes.', exact: true }))
    .toHaveAttribute('data-type', 'success');
  await expect
    .element(tray.getByRole('dialog', { name: 'Some frontmatter keys were omitted.' }))
    .toHaveAttribute('data-type', 'warning');
  await expect
    .element(tray.getByRole('dialog', { name: 'The upstream copy is unchanged.' }))
    .toHaveAttribute('data-type', 'warning');
  expect(tray.getByRole('dialog').elements()).toHaveLength(3);
});

test('identical uploads and imports describe the matching outcome', async () => {
  await mountToaster();
  act(() => {
    announceSkillImport('upload', { name: 'release-notes', alreadyImported: true });
    announceSkillImport('import', { name: 'daily-review', alreadyImported: true });
  });

  const upload = tray.getByRole('dialog', { name: /^release-notes / });
  const imported = tray.getByRole('dialog', { name: /^daily-review / });
  await expect.element(upload).toBeVisible();
  await expect.element(imported).toBeVisible();
  expect(upload.element()).toHaveAccessibleName(
    'release-notes was already added (identical content).',
  );
  expect(imported.element()).toHaveAccessibleName(
    'daily-review was already imported (identical content).',
  );
  expect(tray.getByRole('dialog').elements()).toHaveLength(2);
});

test('a reordered import title preserves the literal name and wraps it within the card', async ({
  onTestFinished,
}) => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await dynamicActivate('ko');
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(320, 480);
  await mountToaster();

  const literal = '<br/> handling “draft”';
  const longName = `notes-${'workspace'.repeat(12)}-مراجعة`;
  act(() => {
    announceSkillImport('import', { name: literal });
    announceSkillImport('import', { name: longName });
  });

  const literalTitle = page.getByRole('heading', { name: /handling “draft”/ });
  await expect.element(literalTitle).toBeVisible();
  expect(literalTitle.element()).toHaveAccessibleName(`${literal}을 가져왔습니다.`);
  await expect.element(literalTitle.getByText(literal, { exact: true })).toHaveTextContent(literal);

  const title = page.getByRole('heading', { name: `${longName}을 가져왔습니다.`, exact: true });
  await expect.element(title).toBeVisible();
  const heading = title.element();
  const name = title.getByText(longName, { exact: true }).element();
  expect(name.tagName).toBe('BDI');
  expect(getComputedStyle(name).unicodeBidi).toBe('isolate');
  await document.fonts.ready;
  const range = document.createRange();
  range.selectNodeContents(name);
  const lines = [...range.getClientRects()];
  const titleBounds = heading.getBoundingClientRect();
  expect(range.getBoundingClientRect().height).toBeGreaterThan(
    Number.parseFloat(getComputedStyle(heading).lineHeight) * 1.5,
  );
  for (const line of lines) {
    expect(line.left).toBeGreaterThanOrEqual(titleBounds.left - 1);
    expect(line.right).toBeLessThanOrEqual(titleBounds.right + 1);
  }
  expect(titleBounds.right).toBeLessThanOrEqual(window.innerWidth);
});
