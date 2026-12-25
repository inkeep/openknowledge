import type { OkAgentPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import { type PlaceRef, placeOf } from '@inkeep/openknowledge-core/names';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import type { ShownBrain } from '@/lib/brain-scope';
import { pageAccountId } from '@/lib/page-account';
import type { PinnedPlace } from '@/lib/pinned-place';
import { type ChatAttachmentChannel, chatAttachmentChannel } from './chat-attachment-channel';
import {
  type AgentThreadClient,
  getAgentThreadClient,
  heldAgentThreadClient,
  holdAgentThreadClient,
} from './thread-client';

export interface ReachedChatPlace {
  readonly pin: Omit<PinnedPlace, 'live'>;
  readonly name: string | null;
  readonly place: PlaceRef;
  readonly threadUrl: string;
}

const NO_SERVER_WHILE_UNSHOWN = '';

function shownBrainOf(view: OkAgentPlace['view']): ShownBrain | null {
  if (view.kind === 'home') return null;
  const { brain } = view;
  return brain.host === 'cloud'
    ? { kind: 'cloud', brain, name: view.name ?? '' }
    : { kind: 'local', brain, server: NO_SERVER_WHILE_UNSHOWN };
}

export async function reachChatPlace(host: AgentChatHost): Promise<ReachedChatPlace> {
  const desktop = window.okDesktop;
  const place = await desktop?.agents?.openPlace?.(host);
  if (place == null) throw new Error(`The chats of ${host} cannot be reached from this window`);
  const { view, folder, endpoint } = place;
  const shown = shownBrainOf(view);
  const account = pageAccountId();
  if (shown?.kind === 'cloud' && account !== null && shown.brain.account.accountId !== account)
    throw new Error(`The chats of ${host} belong to another account than this page`);
  return {
    pin: {
      view,
      shown,
      brain:
        folder === null
          ? null
          : { contentDir: folder, pathSeparator: desktop?.platform === 'win32' ? '\\' : '/' },
    },
    name: view.kind === 'home' ? null : view.name,
    place: view.kind === 'home' ? view.place : placeOf(view.brain),
    threadUrl: endpoint.threadUrl,
  };
}

async function connectToPlace(host: AgentChatHost): Promise<AgentThreadClient> {
  const { pin, threadUrl } = await reachChatPlace(host);
  const client = getAgentThreadClient(pin.shown, pin.view);
  client.showAt(threadUrl);
  client.stepAside();
  return client;
}

export function attachmentChannelOf(client: AgentThreadClient): ChatAttachmentChannel | undefined {
  const { host } = client;
  if (host === undefined || client === getAgentThreadClient())
    return chatAttachmentChannel(undefined);
  const channel = chatAttachmentChannel(host);
  if (channel === undefined) return undefined;
  return {
    async dispatch(request) {
      const answer = await channel.dispatch(request);
      if (answer.ok || answer.reason !== 'not-allowed') return answer;
      return reachChatPlace(host).then(
        () => channel.dispatch(request),
        (error: unknown) => {
          console.warn(
            '[acp-attachment] the place the prompt was sent from was not reached',
            error,
          );
          return answer;
        },
      );
    },
  };
}

export async function changeChatOfPlace<Changed>(
  host: AgentChatHost,
  change: (client: AgentThreadClient) => Promise<Changed>,
): Promise<Changed> {
  const client = heldAgentThreadClient(host) ?? (await connectToPlace(host));
  const release = holdAgentThreadClient(client);
  try {
    return await change(client);
  } finally {
    release();
  }
}
