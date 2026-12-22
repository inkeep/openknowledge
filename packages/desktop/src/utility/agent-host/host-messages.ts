import type { AgentHostIncoming, AgentHostOutgoing } from '../../shared/agent-host.ts';
import type { AgentBrains } from './brains.ts';

export function receiveAgentHostMessages(
  projects: Pick<AgentBrains, 'log' | 'register' | 'terminalSession' | 'update'>,
  reply: (message: AgentHostOutgoing) => void,
  shutdown: () => void,
): (message: AgentHostIncoming) => void {
  return (message) => {
    if (message?.type === 'shutdown') return shutdown();
    if (message?.type === 'register') {
      projects.register(message.project);
      reply({ type: 'registered', requestId: message.requestId });
    }
    if (message?.type === 'update') projects.update(message.epoch, message.request, reply);
    if (message?.type === 'prepare-terminal-session') {
      const { requestId, project, cli, sessionId } = message;
      void projects.terminalSession(project, cli, sessionId).then(
        (folder) => reply({ type: 'terminal-folder', requestId, folder }),
        (err: unknown) => {
          projects.log.warn(
            {
              event: 'terminal-folder-failed',
              err,
              brainKey: project.key,
              cli,
              terminalSessionId: sessionId,
            },
            'terminal session folder could not be prepared',
          );
          reply({
            type: 'terminal-folder-failed',
            requestId,
            reason: err instanceof Error ? err.message : String(err),
          });
        },
      );
    }
  };
}
