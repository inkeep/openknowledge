import {
  isReopenedAfterClose,
  isRetriedRefusal,
} from '@inkeep/openknowledge-core/cloud-request-headers';

const SESSION_MARK = '\0';
const SYNC = 0;
const SYNC_QUESTION = 0;
const SYNC_EVERYTHING = 1;
const AUTH = 2;
const AUTH_DENIED = 1;
const CLOSE = 7;
const SYNC_STATUS = 8;

export interface UnansweredChanges {
  owed(): boolean;
  any(): boolean;
  sent(message: Buffer): void;
  received(message: Buffer): void;
  connectionLost(): void;
}

function headerOf(message: Buffer) {
  let start = 0;
  let addressBytes = 0;
  for (let scale = 1; ; scale *= 128) {
    const byte = message[start] ?? 0;
    start += 1;
    addressBytes += (byte % 128) * scale;
    if (byte < 128) break;
  }
  const end = start + addressBytes;
  return {
    address: message.toString('latin1', start, end),
    type: message[end],
    detail: message[end + 1],
    rest: message.subarray(end + 2),
  };
}

const pageOf = (address: string) => address.split(SESSION_MARK, 1)[0];

interface Session {
  readonly answersOwed: number;
  readonly sentAgainBy: number;
  readonly left: boolean;
}

const unfinished = ({ answersOwed, sentAgainBy }: Session) =>
  answersOwed > 0 || sentAgainBy > performance.now();

export function createUnansweredChanges(sentAgainWithinMs: number): UnansweredChanges {
  const sessions = new Map<string, Session>();
  const sendsAllAgain = (address: string, left = false) =>
    sessions.set(address, {
      answersOwed: 0,
      sentAgainBy: performance.now() + sentAgainWithinMs,
      left,
    });
  return {
    owed: () => [...sessions.values()].some(({ answersOwed }) => answersOwed > 0),
    any: () => [...sessions.values()].some(unfinished),
    sent: (message) => {
      const { address, type, detail } = headerOf(message);
      const session = sessions.get(address);
      if (type === AUTH) {
        const before = [address, ...sessions.keys()].find(
          (other) => sessions.get(other)?.left && pageOf(other) === pageOf(address),
        );
        if (before === undefined) return;
        sessions.delete(before);
        sendsAllAgain(address);
      } else if (type === CLOSE && session !== undefined) {
        if (unfinished(session)) sessions.set(address, { ...session, left: true });
        else sessions.delete(address);
      } else if (type === SYNC && detail !== SYNC_QUESTION)
        sessions.set(address, {
          answersOwed: (session?.answersOwed ?? 0) + 1,
          sentAgainBy: detail === SYNC_EVERYTHING ? 0 : (session?.sentAgainBy ?? 0),
          left: false,
        });
    },
    received: (message) => {
      const { address, type, detail, rest } = headerOf(message);
      const session = sessions.get(address);
      if (session === undefined) return;
      const denied = type === AUTH && detail === AUTH_DENIED;
      if (type === SYNC_STATUS && session.answersOwed > 0)
        sessions.set(address, { ...session, answersOwed: session.answersOwed - 1 });
      else if (denied || type === CLOSE) {
        const comesBack = denied
          ? isRetriedRefusal(rest.toString('latin1', 1))
          : unfinished(session) && isReopenedAfterClose(rest.toString('latin1'));
        if (comesBack && !session.left) sendsAllAgain(address);
        else sessions.delete(address);
      }
    },
    connectionLost: () => {
      for (const [address, session] of sessions)
        if (unfinished(session)) sendsAllAgain(address, true);
        else sessions.delete(address);
    },
  };
}
