import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import type { Page } from '@playwright/test';
import { expect, stubAgentCatalog, test, waitForActiveProviderSynced } from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import { useOnlyAgent } from './early-start-agent.test-helper';
import { withHiddenChatAgent } from './hidden-chat-transport.test-helper';

const CHANGED =
  '. Read it before you answer from it or edit it, even if you read it earlier: it may have changed.';

const QUOTED_PAGE = expect.stringMatching(
  /`(attachment-\w+)`[^\n]*\n\n\1\nMara decides by 14 January\.\n\n\1$/,
);

const recordingAgent = (messagesPath: string, releasePath: string) => `
import { appendFileSync, existsSync } from 'node:fs';
let answers = 0;
import { createInterface } from 'node:readline';
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => write({ jsonrpc: '2.0', id, result });
  if (method === 'initialize')
    reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true } } });
  else if (method === 'session/new') reply({ sessionId: 'recording-session' });
  else if (method === 'session/prompt') {
    const [{ text }, ...rest] = params.prompt;
    const pages = rest.flatMap(({ resource }) =>
      resource?.uri.endsWith('.md') && !resource.uri.endsWith('SKILL.md') ? [resource.text] : [],
    );
    appendFileSync(${JSON.stringify(messagesPath)}, JSON.stringify({ text, pages }) + '\\n');
    const end = () => {
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'recording-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Answer number ' + ++answers + '.' },
          },
        },
      });
      reply({ stopReason: 'end_turn' });
    };
    if (!text.includes('Wait for me')) return end();
    const held = setInterval(() => {
      if (!existsSync(${JSON.stringify(releasePath)})) return;
      clearInterval(held);
      end();
    }, 20);
  } else if (id !== undefined) reply({});
});
`;

function recordingOf(contentDir: string, name: string) {
  const record = join(contentDir, '.openknowledge', 'local', `${name}.messages`);
  return {
    record,
    release: `${record}.release`,
    messages: () =>
      existsSync(record)
        ? readFileSync(record, 'utf8')
            .split('\n')
            .slice(0, -1)
            .map((line) => JSON.parse(line) as { text: string; pages: string[] })
        : [],
  };
}

const everythingConfirmed = (page: Page) =>
  page.waitForFunction(() => window.__activeProvider?.unsyncedChanges === 0);

test('a chat hears that the open page changed since its last message, also when its own agent changed it', async ({
  page,
  api,
  workerServer,
}) => {
  await stubAgentCatalog(page);
  const name = `price-${randomUUID()}`;
  await api.seedDocs([{ name, markdown: 'Mara decides by 14 January.\n' }]);
  const { record, release, messages } = recordingOf(workerServer.contentDir, name);

  await withHiddenChatAgent(
    workerServer,
    async ({ threadId }) => {
      await page.goto(`/#/${name}.md`);
      await waitForActiveProviderSynced(page);
      await page.getByTestId('header-pane-button-agents').click();
      const chat = page.locator('[data-slot="pane-card"][data-pane="agents"]');
      await chat.locator(`[role="tab"][data-tab-id="${threadId}"]`).click();
      const editor = page.locator('.ProseMirror').first();
      const ask = async (question: string): Promise<string | undefined> => {
        await everythingConfirmed(page);
        const before = messages().length;
        await chat.getByTestId('agent-thread-composer').click();
        await page.keyboard.insertText(question);
        await chat.getByTestId('agent-thread-send').click();
        await expect.poll(() => messages().length).toBe(before + 1);
        return messages().at(-1)?.text;
      };
      const turnOver = async () => {
        await expect(chat.getByText(`Answer number ${messages().length}.`)).toBeVisible();
        await expect(chat.getByTestId('agent-thread-working')).toHaveCount(0);
      };
      const opened = `Open page: [${name}](${name}.md)`;

      expect((await ask('First'))?.split('\n\n')).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`${opened}. Its text as the person sees it now is attached`),
          'First',
        ]),
      );
      expect(messages()[0]?.pages).toEqual([QUOTED_PAGE]);
      await turnOver();
      expect(await ask('Nobody changed it')).toBe(`${opened}\n\nNobody changed it`);
      await turnOver();

      await api.patchDoc(name, '14 January', '21 January');
      await expect(editor).toContainText('21 January');
      expect(await ask('A colleague changed it')).toBe(
        `${opened}${CHANGED}\n\nA colleague changed it`,
      );
      await turnOver();
      expect(await ask('Already told')).toBe(`${opened}\n\nAlready told`);
      await turnOver();

      await api.patchDoc(name, '21 January', '7 January');
      await expect(editor).toContainText('7 January');
      await api.patchDoc(name, '7 January', '21 January');
      await expect(editor).toContainText('21 January');
      expect(await ask('A change was taken back')).toBe(
        `${opened}${CHANGED}\n\nA change was taken back`,
      );
      await turnOver();

      await editor.getByText('21 January').click();
      await page.keyboard.press('End');
      await page.keyboard.type(' Ask Lena too.');
      await expect
        .poll(() => readFileSync(join(workerServer.contentDir, `${name}.md`), 'utf8'))
        .toContain('Ask Lena too.');
      expect(await ask('The person changed it')).toBe(
        `${opened}${CHANGED}\n\nThe person changed it`,
      );
      await turnOver();

      expect(await ask('Wait for me')).toBe(`${opened}\n\nWait for me`);
      const documentId = encodeURIComponent(await api.documentId(`${name}.md`));
      const written = await fetch(
        `http://127.0.0.1:${workerServer.port}/v1/brains/local/documents/${documentId}/content/find-replace`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'openknowledge-connection-type': 'desktop_acp_cli',
            [SESSION_ID_HEADER]: threadId,
            [SESSION_NAME_HEADER]: 'Recording agent',
          },
          body: JSON.stringify({ find: '21 January', replace: '28 January' }),
        },
      );
      expect(written.status).toBe(200);
      await expect(editor).toContainText('28 January');
      writeFileSync(release, '');
      await turnOver();
      expect(await ask('Its own change')).toBe(`${opened}${CHANGED}\n\nIts own change`);
      expect(messages().flatMap(({ pages }) => pages)).toHaveLength(1);
    },
    'Recording agent',
    recordingAgent(record, release),
  ).finally(() => {
    for (const path of [record, release]) rmSync(path, { force: true });
  });
});

for (const { change, note } of [
  { change: 'a change', note: CHANGED },
  { change: 'no change', note: '' },
])
  test(`the first follow-up in a chat started from Ask AI reports ${change} of its page as it is`, async ({
    page,
    api,
    workerServer,
  }) => {
    await hideRegistryAgents(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    const name = `ask-${randomUUID()}`;
    await api.seedDocs([{ name, markdown: 'Mara decides by 14 January.\n' }]);
    const { record, release, messages } = recordingOf(workerServer.contentDir, name);
    await withHiddenChatAgent(
      workerServer,
      async (agent) => {
        agent.trackBrowserLaunches(page);
        await useOnlyAgent(page, { agentId: agent.agentId, name: 'Recording agent' });
        await page.goto(`/#/${name}.md`);
        await waitForActiveProviderSynced(page);
        await page
          .getByTestId('ask-ai-composer-card')
          .getByRole('textbox', { name: 'Ask AI' })
          .click();
        await page.keyboard.type('Wait for me');
        await everythingConfirmed(page);
        await page.keyboard.press('Enter');
        await expect.poll(() => messages().length, { timeout: 60_000 }).toBe(1);
        const chat = page
          .locator('[data-slot="pane-card"][data-pane="agents"] [data-agent-thread-root]')
          .filter({ visible: true });
        await expect(chat.getByTestId('agent-thread-working')).toHaveCount(1);
        writeFileSync(release, '');
        await expect(chat.getByText('Answer number 1.')).toBeVisible();
        await expect(chat.getByTestId('agent-thread-working')).toHaveCount(0);

        if (note !== '') {
          await api.patchDoc(name, '14 January', '21 January');
          await expect(page.locator('.ProseMirror').first()).toContainText('21 January');
        }
        await everythingConfirmed(page);
        await chat.getByTestId('agent-thread-composer').click();
        await page.keyboard.insertText('And now?');
        await chat.getByTestId('agent-thread-send').click();

        await expect.poll(() => messages().length).toBe(2);
        expect(messages().map(({ pages }) => pages)).toEqual([[QUOTED_PAGE], []]);
        expect(messages()[1]?.text).toBe(`Open page: [${name}](${name}.md)${note}\n\nAnd now?`);
      },
      'Recording agent',
      recordingAgent(record, release),
    ).finally(() => {
      for (const path of [record, release]) rmSync(path, { force: true });
    });
  });
