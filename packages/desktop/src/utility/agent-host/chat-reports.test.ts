import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, expect, test, vi } from 'vitest';
import { agentBrainFor } from '../../main/agents/agent-brain.ts';
import { createAgentChatList } from '../../main/agents/agent-chat-list.ts';
import { createAgentHost } from '../../main/agents/agent-host.ts';
import { type AgentBrains, createAgentBrains } from './brains.ts';
import { type ChatReports, createChatReports } from './chat-reports.ts';
import { inProcessAgentHost } from './in-process-agent-host.test-helper.ts';

const ASKING_AGENT = `
let buffer = '';
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (line.trim() === '') continue;
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (method === 'session/new') send({ id, result: { sessionId: 's1' } });
    else if (method === 'session/prompt')
      send({
        id: 'ask',
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'call', title: 'Publish', kind: 'execute', rawInput: {} },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
    else if (method !== undefined && id !== undefined) send({ id, result: {} });
  }
});
`;

const hosts: AgentBrains[] = [];
const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await Promise.all(
    directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })),
  );
});

async function agentsHome() {
  const home = await mkdtemp(join(tmpdir(), 'ok-chat-reports-'));
  directories.push(home);
  const globalDir = join(home, '.openknowledge-cloud');
  await mkdir(globalDir, { recursive: true });
  const agent = join(home, 'asking.mjs');
  await writeFile(agent, ASKING_AGENT);
  const agentsFile = join(globalDir, 'test-acp-agents.json');
  await writeFile(
    agentsFile,
    JSON.stringify([{ id: 'asking', name: 'Asking', command: process.execPath, args: [agent] }]),
  );
  return { home, globalDir, agentsFile };
}

test('a window hears every chat, sees one ask for approval, loses the list with the host and gets it back from the next host', async () => {
  vi.stubEnv('SHELL', '');
  const { home, globalDir, agentsFile } = await agentsHome();
  const brain = agentBrainFor({
    home,
    cliPath: join(home, 'missing-ok-cli'),
    cliCommand: process.execPath,
    cliCommandName: 'openknowledge-cloud',
    name: 'Wine',
    project: { kind: 'folder', projectId: 'wine' },
    syncedFolder: null,
  });
  const fork = () => {
    let reports: ChatReports | undefined;
    const brains = createAgentBrains(
      globalDir,
      undefined,
      async () => ({ buildSha: null, minAppVersion: null, appMajor: null }),
      {},
      agentsFile,
      () => reports?.soon(),
    );
    hosts.push(brains);
    return inProcessAgentHost(brains, (send) => {
      reports = createChatReports(brains, send);
      reports.now();
    });
  };
  const heard: (readonly OkAgentChat[] | null)[] = [];
  const agentHost = createAgentHost({
    fork,
    onChatList: (chats) => chatList.report(chats),
    log: { info: () => {}, warn: () => {} },
  });
  const chatList = createAgentChatList({
    windows: () => [
      {
        webContents: {
          isDestroyed: () => false,
          send: (_channel: string, chats: unknown) => {
            heard.push(chats as readonly OkAgentChat[] | null);
          },
        },
      },
    ],
    startHost: () => agentHost.warm(),
  });
  const hears = (chats: unknown) =>
    vi.waitFor(() => expect(heard.at(-1)).toEqual(chats), { timeout: 15_000, interval: 50 });

  expect(chatList.read()).toBeNull();
  await hears([]);

  await agentHost.endpointFor(brain);
  const manager = await hosts[0]?.manager(brain.key);
  if (manager === undefined) throw new Error('brain was not registered');
  const { threadId } = await manager.createThread({ agent: { source: 'custom', id: 'asking' } });
  const row = (state: Partial<OkAgentChat>) => [
    expect.objectContaining({ threadId, brain: { kind: 'folder', projectId: 'wine' }, ...state }),
  ];
  await hears(row({ status: 'ready' }));
  manager.sendPrompt(threadId, 'Publish the list');
  await hears(row({ status: 'awaiting_permission', title: 'Publish the list' }));
  expect(chatList.read()).toEqual(row({ status: 'awaiting_permission' }));

  agentHost.stop();
  expect(heard.at(-1)).toBeNull();
  expect(chatList.read()).toBeNull();

  await vi.waitFor(
    () => {
      chatList.read();
      expect(hosts).toHaveLength(2);
    },
    { timeout: 15_000, interval: 50 },
  );
  await hears(row({ status: 'exited', archived: true }));
}, 60_000);
