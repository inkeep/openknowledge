import { EventEmitter } from 'node:events';
import type { AgentHostChild } from '../../main/agents/agent-host.ts';
import type { AgentHostIncoming, AgentHostOutgoing } from '../../shared/agent-host.ts';
import type { AgentBrains } from './brains.ts';
import { agentHostLifecycle } from './entry.ts';

export function inProcessAgentHost(
  projects: AgentBrains,
  startReports: (send: (message: AgentHostOutgoing) => void) => void = () => {},
): AgentHostChild {
  const events = new EventEmitter();
  const send = (message: AgentHostOutgoing) => {
    events.emit('message', structuredClone(message));
  };
  const host = agentHostLifecycle(
    projects,
    send,
    async () => {},
    () => events.emit('exit', 0),
  );
  startReports(send);
  queueMicrotask(() => {
    events.emit('spawn');
    send({ type: 'ready', url: 'http://127.0.0.1:9', token: 'unused' });
  });
  return Object.assign(events, {
    postMessage: (message: AgentHostIncoming) => host.receive(structuredClone(message)),
    kill() {
      queueMicrotask(() => events.emit('exit', 0));
      return true;
    },
  });
}
