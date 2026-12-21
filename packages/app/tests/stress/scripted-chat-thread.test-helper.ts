import { randomUUID } from 'node:crypto';
import type { Locator } from '@playwright/test';
import { test as base, expect, stubAgentCatalog, waitForActiveProviderSynced } from './_helpers';
import {
  type ScriptedAgentOptions,
  type ScriptedTurns,
  withScriptedChatAgent,
} from './scripted-chat-agent.test-helper';

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const TURN_END = '*[@data-testid="agent-thread-turn-end"]';

interface ScriptedThread {
  readonly surface: Locator;
  readonly threadId: string;
  submit(prompt: string): Promise<void>;
  send(prompt: string): Promise<void>;
  openGate(name: string): void;
  row(title: string): Locator;
  card(title: string): Locator;
  stepRun(label: string): Locator;
  turnEnd(prompt: string): Locator;
  showTurnSteps(prompt: string): Promise<void>;
}

type WithScriptedThread = (
  turns: ScriptedTurns,
  use: (thread: ScriptedThread) => Promise<void>,
  options?: ScriptedAgentOptions,
) => Promise<void>;

export const test = base.extend<{ withScriptedThread: WithScriptedThread }>({
  withScriptedThread: async ({ page, api, workerServer }, provide) => {
    await stubAgentCatalog(page);
    await provide(async (turns, use, options) => {
      const documentPath = `scripted-chat-${randomUUID()}`;
      await api.seedDocs([{ name: documentPath, markdown: '# Scripted chat\n' }]);
      await withScriptedChatAgent(
        workerServer,
        turns,
        async (agent) => {
          await page.goto(`/#/${documentPath}.md`);
          await waitForActiveProviderSynced(page);
          await page.getByTestId('header-pane-button-agents').click();
          const surface = page.locator('[data-slot="pane-card"][data-pane="agents"]');
          await surface.locator(`[role="tab"][data-tab-id="${agent.threadId}"]`).click();
          const composer = surface.getByTestId('agent-thread-composer');
          const titled = (title: string) => ({ name: new RegExp(`^${escaped(title)}\\b`) });
          const submit = async (prompt: string): Promise<void> => {
            await expect(surface.getByRole('button', { name: 'Stop' })).toBeHidden();
            await composer.click();
            await page.keyboard.insertText(prompt);
            await surface.getByTestId('agent-thread-send').click();
          };
          const turnEnd = (prompt: string): Locator =>
            surface
              .getByTestId('agent-thread-user-message')
              .filter({ hasText: prompt })
              .locator(`xpath=following::${TURN_END}[1]`);
          const showTurnSteps = async (prompt: string): Promise<void> => {
            const end = turnEnd(prompt);
            await expect(end).toHaveAttribute('aria-expanded', 'false');
            await end.click();
            await expect(end).toHaveAttribute('aria-expanded', 'true');
            const earlierTurns = await end.evaluate(
              (line, path) =>
                line.ownerDocument.evaluate(
                  `count(preceding::${path})`,
                  line,
                  null,
                  XPathResult.NUMBER_TYPE,
                  null,
                ).numberValue,
              TURN_END,
            );
            const collapsed = surface.locator(
              `xpath=.//*[@data-testid="agent-thread-step-run-toggle"][@aria-expanded="false"][count(preceding::${TURN_END}) = ${earlierTurns + 1}]`,
            );
            for (let left = await collapsed.count(); left > 0; left -= 1) {
              await collapsed.first().press('Enter');
              await expect(collapsed).toHaveCount(left - 1);
            }
          };
          await use({
            surface,
            threadId: agent.threadId,
            submit,
            openGate: agent.openGate,
            row: (title) => surface.getByRole('button', titled(title)),
            card: (title) =>
              surface
                .getByTestId('agent-thread-tool-call')
                .filter({ has: page.getByRole('button', titled(title)) }),
            stepRun: (label) =>
              surface
                .getByTestId('agent-thread-step-run-toggle')
                .and(surface.getByRole('button', titled(label))),
            turnEnd,
            showTurnSteps,
            send: async (prompt) => {
              await submit(prompt);
              await expect(
                surface.getByTestId('agent-thread-user-message').filter({ hasText: prompt }),
              ).toBeVisible();
            },
          });
        },
        options,
      );
    });
  },
});
