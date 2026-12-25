import { randomUUID } from 'node:crypto';
import { expect, test } from './_helpers';

test('an avatar of an agent on another page leads to the page that agent writes next', async ({
  page,
  api,
}) => {
  const id = randomUUID().slice(0, 8);
  const [yours, theirs, next] = ['yours', 'theirs', 'next'].map((name) => `presence-${name}-${id}`);
  await api.seedDocs(
    [yours, theirs, next].map((name) => ({ name, markdown: `The words of ${name}\n` })),
  );
  const claude = { agentId: `claude-${id}`, agentName: 'Claude' };
  const cursor = { agentId: `cursor-${id}`, agentName: 'Cursor' };
  await page.addInitScript(() => localStorage.setItem('ok-acp-follow-file-v1', '0'));
  await page.goto(`/#/${yours}.md`);
  await expect(page.getByText(`The words of ${yours}`)).toBeVisible();

  await api.writeAsAgent(yours, 'Claude was here\n', claude);
  await api.writeAsAgent(theirs, 'Cursor was here\n', cursor);

  const onThisPage = page.getByRole('button', { name: 'Follow Claude', exact: true });
  const onAnotherPage = page.getByRole('button', { name: 'Follow Cursor', exact: true });
  await expect(onThisPage).toBeVisible();
  await expect(onAnotherPage).toHaveAttribute('data-presence-mode', 'idle');
  await onAnotherPage.click();
  await expect(onAnotherPage).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Claude was here')).toBeVisible();

  await api.writeAsAgent(next, 'Cursor moved on\n', cursor);

  await expect(page.getByText('Cursor moved on')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${next}\\.md$`));
});
