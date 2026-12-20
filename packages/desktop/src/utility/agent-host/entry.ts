import { randomBytes } from 'node:crypto';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import {
  acpModelsBody,
  createAcpHarnessAvailabilityProbe,
  getLogger,
  loggerFactory,
  startAgentHostServer,
  testAgentsFileFromEnv,
} from '@inkeep/openknowledge-server';
import type { AgentHostIncoming, AgentHostOutgoing } from '../../shared/agent-host.ts';
import { type AgentBrains, createAgentBrains } from './brains.ts';
import { receiveAgentHostMessages } from './host-messages.ts';

interface ParentPort {
  on(event: 'message', listener: (event: { data: AgentHostIncoming }) => void): void;
  postMessage(message: AgentHostOutgoing): void;
}

export const CHATS_REPORT_SETTLE_MS = 500;

export async function runAgentHost(parentPort: ParentPort, globalDir = openKnowledgeUserHomeDir()) {
  let reported = '[]';
  let reportDue = false;
  const reportChats = () => {
    reportDue = false;
    void brains.chats().then((chats) => {
      const next = JSON.stringify(chats);
      if (next === reported) return;
      reported = next;
      parentPort.postMessage({ type: 'chats', chats });
    });
  };
  const brains = createAgentBrains(
    globalDir,
    (key) => parentPort.postMessage({ type: 'thread-started', key }),
    undefined,
    {},
    testAgentsFileFromEnv(process.env, (message) =>
      getLogger('agent-host').warn({ reason: 'outside-test-sandbox' }, message),
    ),
    () => {
      if (reportDue) return;
      reportDue = true;
      setTimeout(reportChats, CHATS_REPORT_SETTLE_MS);
    },
  );
  const acpHarnessAvailability = createAcpHarnessAvailabilityProbe();
  const token = randomBytes(24).toString('base64url');
  const starting = startAgentHostServer({
    token,
    log: brains.log,
    manager: (key) => brains.manager(key),
    catalog: () => brains.catalog(acpHarnessAvailability),
    models: (agentId) => acpModelsBody(agentId, { acpHarnessAvailability, log: brains.log }),
  });
  const host = agentHostLifecycle(
    brains,
    (message) => parentPort.postMessage(message),
    () => starting.then((server) => server.close()),
    () => process.exit(0),
  );
  parentPort.on('message', ({ data }) => host.receive(data));
  process.once('SIGTERM', host.shutdown);
  process.once('SIGINT', host.shutdown);
  const server = await starting;
  if (!host.draining) parentPort.postMessage({ type: 'ready', url: server.url, token });
}

export function agentHostLifecycle(
  brains: AgentBrains,
  send: (message: AgentHostOutgoing) => void,
  closeServer: () => Promise<void>,
  exit: () => void,
) {
  let draining = false;
  const shutdown = () => {
    if (draining) return;
    draining = true;
    void Promise.allSettled([closeServer(), brains.close()]).then(exit);
  };
  const receive = receiveAgentHostMessages(brains, send, shutdown);
  return {
    shutdown,
    get draining() {
      return draining;
    },
    receive(data: AgentHostIncoming) {
      if (!draining) receive(data);
    },
  };
}

const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (port) {
  excludeWorkingDirectoryFromProgramLookup();
  loggerFactory.configure({ pinoConfig: { consoleFormat: 'json' } });
  void runAgentHost(port);
}
