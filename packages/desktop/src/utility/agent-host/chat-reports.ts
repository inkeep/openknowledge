import type { AgentHostOutgoing } from '../../shared/agent-host.ts';
import type { AgentBrains } from './brains.ts';

const CHATS_REPORT_SETTLE_MS = 500;

export interface ChatReports {
  now(): void;
  soon(): void;
}

export function createChatReports(
  brains: Pick<AgentBrains, 'chats' | 'chatList'>,
  send: (message: AgentHostOutgoing) => void,
): ChatReports {
  let sentChats = '[]';
  let sentList: string | undefined;
  let due = false;
  const now = () => {
    due = false;
    void brains.chats().then((chats) => {
      const next = JSON.stringify(chats);
      if (next === sentChats) return;
      sentChats = next;
      send({ type: 'chats', chats });
    });
    void brains.chatList().then((chats) => {
      const next = JSON.stringify(chats);
      if (next === sentList) return;
      sentList = next;
      send({ type: 'chat-list', chats });
    });
  };
  return {
    now,
    soon() {
      if (due) return;
      due = true;
      setTimeout(now, CHATS_REPORT_SETTLE_MS);
    },
  };
}
