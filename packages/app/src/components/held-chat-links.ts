import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { WindowTarget, WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { type LocalFile, localFileOfHref } from '@/components/acp/chat-file-links';
import type { ShownBrain } from '@/lib/brain-scope';

export type HeldChatLink =
  | { readonly kind: 'route'; readonly hash: string }
  | { readonly kind: 'file'; readonly file: LocalFile };

export function brainIdentityOf(shown: ShownBrain | null): BrainIdentity | null {
  switch (shown?.kind) {
    case 'local':
      return { host: 'device', brainId: shown.brain.brainId };
    case 'cloud':
      return { host: 'cloud', server: shown.brain.account.server, brainId: shown.brain.brainId };
    default:
      return null;
  }
}

export function chatTargetOf(
  place:
    | { readonly pin: { readonly shown: ShownBrain | null; readonly view: WindowView | null } }
    | undefined,
  threadId: string,
): WindowTarget | null {
  const destination = { kind: 'agent-session', agentSession: threadId } as const;
  const brain = brainIdentityOf(place?.pin.shown ?? null);
  if (brain !== null) return { kind: 'brain', brain, destination };
  const view = place?.pin.view;
  return view?.kind === 'home' ? { kind: 'home', place: view.place, destination } : null;
}

export function heldChatLinkOf(anchor: HTMLAnchorElement): HeldChatLink | null {
  const href = anchor.getAttribute('href');
  if (href === null || anchor.target === '_blank') return null;
  if (href.startsWith('#/')) return { kind: 'route', hash: href };
  const url = URL.parse(href, window.location.href);
  if (url?.origin === window.location.origin && url.hash.startsWith('#/'))
    return { kind: 'route', hash: url.hash };
  if (anchor.dataset.streamdown !== 'link' || window.okDesktop?.shell === undefined) return null;
  const file = localFileOfHref(href);
  return file === null ? null : { kind: 'file', file };
}
