import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { IpcInvoker } from '../shared/ipc-invoke.ts';

export function createChatAttachmentBridge(
  invoke: IpcInvoker,
): NonNullable<OkDesktopBridge['chatAttachments']> {
  return { dispatch: (request, host) => invoke('ok:chat-attachments:dispatch', request, host) };
}
