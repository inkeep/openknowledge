import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { type SendableWebContents, sendToRenderer } from '../../shared/ipc-send.ts';

export function createAgentChatList({
  windows,
  startHost,
}: {
  readonly windows: () => Iterable<{ readonly webContents: Required<SendableWebContents> }>;
  readonly startHost: () => void;
}) {
  let latest: readonly OkAgentChat[] | null = null;
  return {
    report(chats: readonly OkAgentChat[] | null): void {
      if (chats === latest) return;
      latest = chats;
      for (const { webContents } of windows())
        if (!webContents.isDestroyed()) sendToRenderer(webContents, 'ok:agents:chat-list', chats);
    },
    read(): readonly OkAgentChat[] | null {
      startHost();
      return latest;
    },
  };
}
