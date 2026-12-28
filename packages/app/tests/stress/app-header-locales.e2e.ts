import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

function plainMessages(locale: string): ReadonlyMap<string, string> {
  const path = fileURLToPath(new URL(`../../src/locales/${locale}/messages.json`, import.meta.url));
  const { messages } = JSON.parse(readFileSync(path, 'utf8')) as {
    messages: Record<string, unknown[]>;
  };
  return new Map(
    Object.entries(messages).flatMap(([id, [text, ...rest]]) =>
      typeof text === 'string' && rest.length === 0 ? [[id, text] as const] : [],
    ),
  );
}

const ENGLISH = plainMessages('en');
const MARKED = plainMessages('pseudo');

function marked(english: string): string {
  const id = [...ENGLISH].find(([, text]) => text === english)?.[0];
  const text = id === undefined ? undefined : MARKED.get(id);
  if (text === undefined || text === english)
    throw new Error(`The pseudolocale leaves "${english}" unmarked`);
  return text;
}

test('the served page shows the web header, in the language its address asks for, and leaves the product name alone', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'header-language', markdown: '# Header language\n' }]);
  await page.goto('/?lang=pseudo#/header-language.md');
  await waitForActiveProviderSynced(page);
  const header = page.getByRole('banner', { name: marked('Application'), exact: true });
  for (const name of ['Settings', 'Resources', 'Agents'])
    await expect(header.getByRole('button', { name: marked(name), exact: true })).toBeVisible();
  await expect(header.getByRole('button', { name: marked('Terminal'), exact: true })).toHaveCount(
    0,
  );
  await expect(page).toHaveTitle(/^header-language · .+ · OpenKnowledge$/);
});
