import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  expectDocumentShown,
  goInPage,
  HANDBOOK_PATH,
  openCloudBrainPageAt,
  pageNotFound,
  shownEditors,
} from './cloud-brain-page.test-helper';

const ROADMAP = 'Roadmap.md';
const RESUME = 'notes/Café résumé.md';
const QUESTIONS = 'notes/Q&A.md';
const SETTINGS = 'settings.md';
const DOCUMENTS = [ROADMAP, RESUME, QUESTIONS, SETTINGS];
const at = (path: string) => `${HANDBOOK_PATH}/~/${path}`;
const canonical = (path: string) => at(path.split('/').map(encodeURIComponent).join('/'));
const shownAddress = () =>
  `${window.location.pathname}${window.location.search}${window.location.hash}`;

async function expectNotFoundAt(address: string): Promise<void> {
  await expect.element(pageNotFound, { message: address }).toBeVisible();
  await expect.element(shownEditors, { message: address }).not.toBeInTheDocument();
  expect(shownAddress(), address).toBe(address);
}

test('an address one step off a page’s shows Page not found, and any encoding of its own opens it', async () => {
  await openCloudBrainPageAt(at('roadmap.md'), { documents: DOCUMENTS });
  await expectNotFoundAt(at('roadmap.md'));

  for (const refused of ['Roadmap', 'Caf%C3%A9%20r%C3%A9sum%C3%A9.md', 'notes%2FRoadmap.md']) {
    await goInPage(canonical(ROADMAP));
    await expectDocumentShown(ROADMAP);
    await expect.element(pageNotFound).not.toBeInTheDocument();
    await goInPage(at(refused));
    await expectNotFoundAt(at(refused));
  }

  for (const [spelled, path] of [
    [canonical(RESUME).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()), RESUME],
    [at('notes/Q&A.md'), QUESTIONS],
    [canonical(SETTINGS), SETTINGS],
  ] as const) {
    await goInPage(spelled);
    await expectDocumentShown(path);
    await expect.poll(shownAddress).toBe(canonical(path));
  }
});

test('a folder’s overview links its pages by their address and opens them in place', async () => {
  await openCloudBrainPageAt(at('notes/'), { documents: ['notes.md', 'notes/plan.md'] });
  const plan = page
    .getByTestId('editor-pane:pane-main')
    .getByRole('link', { name: 'plan', exact: true });
  await expect
    .element(plan, { message: 'notes/ is the folder, not the page notes.md' })
    .toHaveAttribute('href', at('notes/plan.md'));
  await plan.click();
  await expectDocumentShown('notes/plan.md');
  expect(shownAddress()).toBe(at('notes/plan.md'));
});

const listingFailed = page.getByRole('region', { name: "Couldn't open document" });
const tryAgain = listingFailed.getByRole('button', { name: 'Try again' });

function failFileList(fake: SettingsApiFake): () => void {
  fake.failEvery('brains.documents.lookup', { answer: 'none', applied: false });
  return fake.failEvery('brains.files.list', { status: 500 });
}

test('a viewer whose file list fails can try again, then gets Page not found, not an empty page, for a name no page has', async () => {
  let recover = () => {};
  await openCloudBrainPageAt(at(ROADMAP), {
    role: 'viewer',
    documents: DOCUMENTS,
    prepare: (fake) => {
      recover = failFileList(fake);
    },
  });
  await expect.element(listingFailed).toBeVisible();
  await expect.element(shownEditors).not.toBeInTheDocument();
  await expect.element(pageNotFound).not.toBeInTheDocument();
  await expect.element(tryAgain).toHaveFocus();

  await userEvent.keyboard('{Enter}');
  await expect.element(tryAgain).toHaveFocus();
  await expect.element(shownEditors).not.toBeInTheDocument();

  recover();
  await userEvent.keyboard('{Enter}');
  await expectDocumentShown(ROADMAP);
  await expect.element(listingFailed).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement?.closest('[data-editor-region]')).not.toBeNull();

  await goInPage(at('Never%20Written.md'));
  await expectNotFoundAt(at('Never%20Written.md'));
  await expect.element(pageNotFound).toHaveFocus();
});

test('a viewer whose file list comes back at a name no page has gets Page not found there, and at a name one step off a page’s', async () => {
  let recover = () => {};
  await openCloudBrainPageAt(at('Never%20Written.md'), {
    role: 'viewer',
    documents: DOCUMENTS,
    prepare: (fake) => {
      recover = failFileList(fake);
    },
  });
  await expect.element(tryAgain).toHaveFocus();

  recover();
  await userEvent.keyboard('{Enter}');
  await expectNotFoundAt(at('Never%20Written.md'));
  await expect.element(pageNotFound).toHaveFocus();

  for (const refused of ['roadmap.md', 'Roadmap']) {
    await goInPage(canonical(ROADMAP));
    await expectDocumentShown(ROADMAP);
    await goInPage(at(refused));
    await expectNotFoundAt(at(refused));
  }
});
