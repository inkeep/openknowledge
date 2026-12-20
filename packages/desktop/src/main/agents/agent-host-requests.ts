import { BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS } from '../../shared/agent-host.ts';

export const TERMINAL_FOLDER_TIMEOUT_MS = 3 * BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS;

interface HostWait<Host, Answer> {
  readonly host: Host;
  readonly answered: PromiseWithResolvers<Answer>;
}

export function createAgentHostRequests<Host, Answer>(timeoutMs: number, timeoutMessage: string) {
  let lastRequestId = 0;
  const waits = new Map<number, HostWait<Host, Answer>>();

  return {
    async request(
      host: Host,
      ready: Promise<unknown>,
      send: (requestId: number) => void,
    ): Promise<Answer> {
      lastRequestId += 1;
      const requestId = lastRequestId;
      const answered = Promise.withResolvers<Answer>();
      waits.set(requestId, { host, answered });
      const timer = setTimeout(() => answered.reject(new Error(timeoutMessage)), timeoutMs);
      try {
        await Promise.race([ready, answered.promise]);
        send(requestId);
        return await answered.promise;
      } finally {
        clearTimeout(timer);
        waits.delete(requestId);
      }
    },
    resolve(requestId: number, answer: Answer): void {
      waits.get(requestId)?.answered.resolve(answer);
    },
    reject(requestId: number, error: Error): void {
      waits.get(requestId)?.answered.reject(error);
    },
    hostExited(host: Host, code: number): void {
      for (const wait of waits.values())
        if (wait.host === host)
          wait.answered.reject(
            new Error(`The agent host exited with code ${code} before it answered.`),
          );
    },
  };
}
