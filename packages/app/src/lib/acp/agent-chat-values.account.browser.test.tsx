import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../brain-capabilities';
import { brainPrincipalFor } from '../brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '../brain-scope';
import { installClients } from '../data/clients/installed-clients';
import { createWebClients } from '../data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from '../page-account';
import { rememberChatValues, useAgentChatValues } from './agent-chat-values';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));

function signInAs(accountId: string): void {
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function showCloudBrainOf(accountId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: BRAIN_ID,
    },
    name: 'Field notes',
  });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({ ...brainPrincipalFor('editor'), id: accountId });
}

function leaveBrain(): void {
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
}

function codexChatOn(model: string): ThreadInfo {
  return {
    threadId: `codex-${model}`,
    agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
    title: 'Chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'gpt-6.2-sol', name: '6.2 Sol' },
          { value: 'gpt-6.2-mini', name: '6.2 Mini' },
        ],
      },
    ],
  };
}

function LatestModel() {
  return (
    <output aria-label="Latest model">
      {useAgentChatValues('codex-acp').configOptions.model ?? 'none'}
    </output>
  );
}

async function expectLatestModel(model: string): Promise<void> {
  const view = renderWithI18n(<LatestModel />);
  await expect.element(page.getByRole('status', { name: 'Latest model' })).toHaveTextContent(model);
  view.unmount();
}

beforeEach(() => {
  installClients(createWebClients({ cloudServer: SERVER, onSignedIn: () => {} }));
});

afterEach(() => {
  resetPageAccountForTests();
  leaveBrain();
  localStorage.clear();
});

test("the model of an account's latest chat is not shown to another account on this computer, and comes back with its account", async () => {
  signInAs('usr_1a2b');
  rememberChatValues(codexChatOn('gpt-6.2-mini'));
  await expectLatestModel('gpt-6.2-mini');

  signInAs('usr_9z9z');
  await expectLatestModel('none');
  rememberChatValues(codexChatOn('gpt-6.2-sol'));
  await expectLatestModel('gpt-6.2-sol');

  signInAs('usr_1a2b');
  await expectLatestModel('gpt-6.2-mini');
});

test('the model of a chat run while signed out is not shown to an account that signs in', async () => {
  rememberChatValues(codexChatOn('gpt-6.2-sol'));
  await expectLatestModel('gpt-6.2-sol');

  signInAs('usr_1a2b');
  await expectLatestModel('none');
});

test("a page signed in to one account neither shows nor keeps a model for a brain shown as another's", async () => {
  signInAs('usr_1a2b');
  rememberChatValues(codexChatOn('gpt-6.2-mini'));

  showCloudBrainOf('usr_9z9z');
  await expectLatestModel('none');
  rememberChatValues(codexChatOn('gpt-6.2-sol'));

  leaveBrain();
  await expectLatestModel('gpt-6.2-mini');
  signInAs('usr_9z9z');
  await expectLatestModel('none');
});
