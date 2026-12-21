import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';

export interface ChatAttachmentChannel {
  dispatch(request: ChatAttachmentRequest): Promise<ChatAttachmentResult>;
}

export function chatAttachmentChannel(host: string | undefined): ChatAttachmentChannel | undefined {
  const bridge = typeof window === 'undefined' ? undefined : window.okDesktop?.chatAttachments;
  if (bridge === undefined) return undefined;
  if (host === undefined) return bridge;
  return { dispatch: (request) => bridge.dispatch(request, host) };
}
