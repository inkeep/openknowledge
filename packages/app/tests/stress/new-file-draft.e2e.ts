import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, routeBrainMutation, test, waitForActiveProviderSynced } from './_helpers';
import { deleteBrainPath } from './_helpers/brain-mutation-requests.ts';

async function openNewFile(page: Page, name: string) {
  await page.goto('/#/test-doc.md');
  await waitForActiveProviderSynced(page);
  await nameFile(page, name);
}

async function nameFile(page: Page, name: string) {
  await page.keyboard.press('ControlOrMeta+KeyK');
  await page
    .getByRole('option', { name: /^New file/ })
    .first()
    .click();
  await page.getByLabel('File name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
}

async function copyOf(name: string) {
  const storagePath = '/src/lib/storage-scope.ts';
  const recoveryPath = '/src/editor/recovered-edits.ts';
  const storage: typeof import('../../src/lib/storage-scope') = await import(storagePath);
  const recovery: typeof import('../../src/editor/recovered-edits') = await import(recoveryPath);
  const scope = { namespace: null, storageScope: storage.brainStorageScope() };
  return (await recovery.readRecoveredEdits(scope)).find((edit) => edit.documentPath === name)
    ?.markdown;
}

test('a draft with frontmatter opens in source as one undoable Markdown edit', async ({
  page,
  workerServer,
}) => {
  const name = `properties-${randomUUID()}.md`;
  const markdown = '---\ntitle: Hello\n---\n\nOpening **thoughts**.\n';
  const reply = Promise.withResolvers<void>();
  const created = Promise.withResolvers<number>();
  try {
    await routeBrainMutation(page, 'create-page', async (route) => {
      const response = await route.fetch();
      created.resolve(response.status());
      await reply.promise;
      await route.fulfill({ response });
    });
    await page.setViewportSize({ width: 2200, height: 1000 });
    await page.goto('/#/test-doc.md');
    await waitForActiveProviderSynced(page);
    await page.getByTestId('editor-new-tab-button').click();
    await page.locator('[data-editor-tab-id="test-doc.md"]').click({ button: 'right' });
    await page.getByTestId('editor-tab-context-split-right').click();
    await expect(page.locator('[data-editor-pane-tabs]')).toHaveCount(2);
    await page
      .locator('[data-editor-pane-tabs]')
      .first()
      .locator('[data-editor-tab-sortable]')
      .first()
      .click();
    await nameFile(page, name);
    await page.getByRole('textbox', { name: 'Draft body' }).fill(markdown);
    expect(await created.promise).toBe(201);
    reply.resolve();
    const source = page.getByRole('textbox', { name: /^Markdown source/ });
    await expect(source).toBeFocused();
    const saved = () => readFileSync(join(workerServer.contentDir, name), 'utf8');
    await expect.poll(saved).toBe(markdown);
    const other = page.locator('[data-ok-activity-host="test-doc.md"] .ProseMirror');
    await expect(other).toBeVisible();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(saved).toBe('');
    await other.click();
    await expect(source).toBeVisible();
    await source.click();
    await page.getByRole('button', { name: 'Markdown editor', pressed: true }).click();
    await expect(page.locator(`[data-ok-activity-host="${name}"] .ProseMirror`)).toBeVisible();
    await expect(other).toBeVisible();
  } finally {
    reply.resolve();
    await deleteBrainPath(workerServer.baseURL, 'file', name);
  }
});

test('the mode shortcut during a frontmatter handoff cannot strand the draft or change the saved mode', async ({
  page,
  workerServer,
}) => {
  const name = `early-${randomUUID()}.md`;
  const markdown = '---\ntitle: Plan\n---\n\nOnly once 🌓\n';
  const release = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let creates = 0;
  try {
    await routeBrainMutation(page, 'create-page', async (route) => {
      creates++;
      await reply.promise;
      await route.continue();
    });
    await openNewFile(page, name);
    await page.getByRole('textbox', { name: 'Draft body' }).fill(markdown);
    await page.evaluate(async () => {
      const modulePath = '/src/editor/use-editor-mode.ts';
      const mode: typeof import('../../src/editor/use-editor-mode') = await import(modulePath);
      mode.persistMode('source');
    });
    const moduleUrl = '**/src/editor/SourceEditor.tsx*';
    await page.route(moduleUrl, async (route) => {
      await release.promise;
      await route.continue();
    });
    const loading = page.waitForRequest(moduleUrl);
    reply.resolve();
    await loading;
    const toggle = page.getByRole('button', { name: 'Markdown editor' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('ControlOrMeta+Alt+KeyM');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    release.resolve();
    const source = page.getByRole('textbox', { name: /^Markdown source/ });
    await expect(source).toBeFocused();
    const saved = () => readFileSync(join(workerServer.contentDir, name), 'utf8');
    await expect.poll(saved).toBe(markdown);
    expect(await page.evaluate(() => window.__OK_EDITOR_MODE__)).toBe('source');
    await expect(toggle).toBeEnabled();
    expect(creates).toBe(1);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(saved).toBe('');
    await page.keyboard.press('ControlOrMeta+Alt+KeyM');
    await expect(page.locator(`[data-ok-activity-host="${name}"] .ProseMirror`)).toBeVisible();
  } finally {
    release.resolve();
    reply.resolve();
    await deleteBrainPath(workerServer.baseURL, 'file', name);
  }
});

test('a lost receipt retries the same create and transfers the draft once', async ({
  page,
  workerServer,
}) => {
  const name = `reply-${randomUUID()}.md`;
  const keys: string[] = [];
  const landed = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  try {
    await routeBrainMutation(page, 'create-page', async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      expect(body).toMatchObject({ path: name, content: '', idempotencyKey: expect.any(String) });
      keys.push(String(body.idempotencyKey));
      if (keys.length > 1) return route.continue();
      const result = await route.fetch();
      landed.resolve(result.status());
      await release.promise;
      await route.abort('failed');
    });
    await openNewFile(page, name);
    const draft = page.getByRole('textbox', { name: 'Draft body' });
    await draft.fill('Only once');
    await expect.poll(() => page.evaluate(copyOf, name)).toBe('Only once');
    expect(await landed.promise).toBe(201);
    release.resolve();
    const editor = page.locator('.ProseMirror:focus');
    await expect(editor).toHaveText('Only once');
    await page.keyboard.type(' and more');
    await expect
      .poll(() => readFileSync(join(workerServer.contentDir, name), 'utf8'))
      .toBe('Only once and more\n');
    expect(keys).toEqual([keys[0], keys[0]]);
    await expect.poll(() => page.evaluate(copyOf, name)).toBeUndefined();
    await expect
      .poll(() => page.evaluate(() => window.__providerPool?.hasUnsavedWork()))
      .toBe(false);
  } finally {
    release.resolve();
    await deleteBrainPath(workerServer.baseURL, 'file', name);
  }
});

for (const { end, draft, next, saved } of [
  { end: 'space', draft: 'We met at ', next: 'ten', saved: 'We met at ten\n' },
  { end: 'new line', draft: 'Bag\n- map\n', next: '- rope', saved: 'Bag\n\n- map\n- rope\n' },
]) {
  test(`typing goes on behind the last ${end} of a draft`, async ({ page, workerServer }) => {
    const name = `last-${randomUUID()}.md`;
    const reply = Promise.withResolvers<void>();
    const created = Promise.withResolvers<number>();
    try {
      await routeBrainMutation(page, 'create-page', async (route) => {
        const response = await route.fetch();
        created.resolve(response.status());
        await reply.promise;
        await route.fulfill({ response });
      });
      await openNewFile(page, name);
      const draftBody = page.getByRole('textbox', { name: 'Draft body' });
      await expect(draftBody).toBeFocused();
      await page.keyboard.type(draft);
      await expect(draftBody).toHaveValue(draft);
      expect(await created.promise).toBe(201);
      reply.resolve();
      await expect(page.locator('.ProseMirror:focus')).toContainText(draft.trim().slice(-4));
      await page.keyboard.type(next);
      await expect
        .poll(() => readFileSync(join(workerServer.contentDir, name), 'utf8'))
        .toBe(saved);
    } finally {
      reply.resolve();
      await deleteBrainPath(workerServer.baseURL, 'file', name);
    }
  });
}

test('a draft kept while offline survives a renderer crash without another create', async ({
  page,
}) => {
  const name = `offline-${randomUUID()}.md`;
  const text = 'Unsent 🌓\n\nLine two';
  const offline = Promise.withResolvers<void>();
  const keys = new Set<string>();
  await routeBrainMutation(page, 'create-page', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    expect(body).toMatchObject({ path: name, content: '', idempotencyKey: expect.any(String) });
    keys.add(String(body.idempotencyKey));
    await offline.promise;
    await route.abort('internetdisconnected');
  });
  await openNewFile(page, name);
  await expect(page.getByRole('textbox', { name: 'Draft body' })).toBeFocused();
  await page.evaluate(copyOf, name);
  await page.context().setOffline(true);
  try {
    offline.resolve();
    await page.keyboard.insertText(text);
    await expect.poll(() => page.evaluate(copyOf, name)).toBe(text);
    const cdp = await page.context().newCDPSession(page);
    const crashed = page.waitForEvent('crash');
    void cdp.send('Page.crash').catch(() => undefined);
    await crashed;
    await page.close();
  } finally {
    await page.context().setOffline(false);
  }
  const reopened = await page.context().newPage();
  let createsAfterRestart = 0;
  await routeBrainMutation(reopened, 'create-page', async (route) => {
    createsAfterRestart++;
    await route.abort('failed');
  });
  await reopened.goto('/#/test-doc.md');
  await waitForActiveProviderSynced(reopened);
  await expect(
    reopened.getByRole('dialog', { name: /Kept unsent edits to offline-/ }),
  ).toBeVisible();
  expect(await reopened.evaluate(copyOf, name)).toBe(text);
  expect(keys.size).toBe(1);
  expect(createsAfterRestart).toBe(0);
  await reopened.close();
});

test('typing before the receipt joins a peer in the confirmed page and undo leaves the peer intact', async ({
  page,
  browser,
  baseURL,
  workerServer,
}) => {
  const name = `plan-${randomUUID()}.md`;
  const reply = Promise.withResolvers<void>();
  const created = Promise.withResolvers<number>();
  await using profile = await browser.newContext({ baseURL });
  const peer = await profile.newPage();
  try {
    await peer.goto('/#/test-doc.md');
    await waitForActiveProviderSynced(peer);
    await routeBrainMutation(page, 'create-page', async (route) => {
      const response = await route.fetch();
      created.resolve(response.status());
      await reply.promise;
      await route.fulfill({ response });
    });
    await openNewFile(page, name);
    const draft = page.getByRole('textbox', { name: 'Draft body' });
    await expect(draft).toBeFocused();
    await page.keyboard.type('My first words');
    await expect(draft).toHaveValue('My first words');
    await expect(page).toHaveURL(/#\/test-doc\.md$/);
    expect(await created.promise).toBe(201);
    await peer.goto(`/#/${name}`);
    await waitForActiveProviderSynced(peer);
    const theirs = peer
      .locator(`[data-ok-activity-host="${name}"]`)
      .getByRole('textbox', { name: 'Page content' });
    await theirs.locator('p').first().click();
    await expect(theirs).toBeFocused();
    await peer.keyboard.type('A peer wrote here');
    await expect(theirs).toHaveText('A peer wrote here');
    await expect
      .poll(() => readFileSync(join(workerServer.contentDir, name), 'utf8'))
      .toBe('A peer wrote here\n');
    reply.resolve();
    const mine = page.locator('.ProseMirror:focus');
    await expect(mine).toContainText('My first words');
    await expect(mine).toContainText('A peer wrote here');
    await expect(theirs).toContainText('My first words');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(mine).toHaveText('A peer wrote here');
    await expect(theirs).toHaveText('A peer wrote here');
  } finally {
    reply.resolve();
    await peer.close();
    await deleteBrainPath(workerServer.baseURL, 'file', name);
  }
});
