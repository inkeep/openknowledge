import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { createHandler } from '../shared/ipc-handler.ts';
import type { createChatAttachments } from './chat-attachments.ts';

export interface ChatAttachmentPlace {
  readonly shown: string;
  holds(host: string): boolean;
}

function ownerOf(place: ChatAttachmentPlace | null, host: string | undefined): string | null {
  if (place === null) return null;
  if (host === undefined || host === place.shown) return place.shown;
  return place.holds(host) ? host : null;
}

export function registerChatAttachmentIpc(opts: {
  ipc: IpcMain;
  attachments: ReturnType<typeof createChatAttachments>;
  placeOfSender(event: IpcMainInvokeEvent): ChatAttachmentPlace | null;
}): void {
  createHandler(opts.ipc)('ok:chat-attachments:dispatch', (event, request, host) => {
    const brain = ownerOf(opts.placeOfSender(event), host);
    if (brain === null) return { ok: false, reason: 'not-allowed' };
    return opts.attachments.dispatch(brain, request);
  });
}
