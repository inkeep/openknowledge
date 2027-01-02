import type { OkHeldChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { brainKey, type CloudPlaceRef, placeKey, placeOf } from '@inkeep/openknowledge-core/names';
import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { goToBrain } from '@/cloud-web/desktop-window/go-to-brain';
import { useHeldPlacePages } from '@/cloud-web/desktop-window/held-place-pages';
import { goToWindowTarget } from '@/cloud-web/desktop-window/window-targets';
import { shellQueries } from '@/cloud-web/shell-data';
import { shellWorkspaces } from '@/cloud-web/shell-lists';
import { useShellLocation } from '@/cloud-web/use-shell-location';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import {
  type ListedPageFilenames,
  ListedPageFilenamesContext,
  PageListContextBridge,
  type PageListContextValue,
  useOptionalPageList,
} from '@/components/PageListContext';
import { PaneCard } from '@/components/ui/pane-card';
import {
  DocumentContextBridge,
  type DocumentContextValue,
  useOptionalDocumentContext,
} from '@/editor/DocumentContext';
import { heldPlaceEndpoint, shownHome, subscribeWindowReportTaken } from '@/lib/acp/agent-host';
import { startAgentSessionBanners } from '@/lib/acp/agent-session-banners';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { type ReachedChatPlace, reachChatPlace } from '@/lib/acp/chat-places';
import {
  type AgentThreadClient,
  getAgentThreadClient,
  holdAgentThreadClient,
  useAgentChatHost,
  useAgentThread,
  useAppliedWindowView,
} from '@/lib/acp/thread-client';
import type { Brain } from '@/lib/brain-paths';
import {
  getShownBrain,
  type ShownBrain,
  subscribeShownBrain,
  useShownBrain,
} from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { type DockPaneLength, sameDockPaneLength } from '@/lib/dock-layout';
import type { DockEdge } from '@/lib/dock-tree';
import { type PinnedPlace, PinnedPlaceContext } from '@/lib/pinned-place';
import { thisComputerLabel } from '@/lib/platform-labels';
import { moveHostPreservingScroll, observeHostScrollRestore } from '@/lib/preserve-subtree-scroll';
import { useListedLocalBrains, useShownBrainName } from '@/lib/shown-brain-listing';
import { toast } from '@/lib/toast';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';
import { openChatFileLink } from './acp/chat-file-links';
import { HeldPlacePagesContext } from './acp/doc-path-links-context';
import { ThreadTabIcon, ThreadTabPeek, ThreadTabScreenReaderStatus } from './acp/ThreadTabStatus';
import { brainIdentityOf, chatTargetOf, heldChatLinkOf } from './held-chat-links';
import type { SessionsHost } from './SessionsHost';
import { SessionsHostRegion } from './SessionsHostRegion';
import type { TerminalTabDescriptor } from './TerminalTabStrip';
import {
  guestTabId,
  mergeWindowOrder,
  neighbourOf,
  type PlaceLabel,
  type PublishedGroupTabs,
  sameOrder,
  samePublished,
  type TabKey,
  tabBrains,
  tabKey,
  tabKeyParts,
  type WindowTabsBinding,
} from './window-agent-tabs';

type AgentsSessionsHostProps = Extract<
  ComponentProps<typeof SessionsHost>,
  { readonly surface: 'agents-panel' }
>;

export type AgentsPanelSlotProps = Omit<AgentsSessionsHostProps, 'surface' | 'held' | 'windowTabs'>;

type PlaceSessions = Omit<AgentsPanelSlotProps, 'container'>;

interface BridgedBrainContexts {
  readonly document: DocumentContextValue | null;
  readonly pageList: PageListContextValue | null;
  readonly listedPageFilenames: ListedPageFilenames | undefined;
}

type PlacePin = Omit<PinnedPlace, 'live'>;

interface LentSlot {
  readonly host: AgentChatHost;
  readonly pin: PlacePin;
  readonly label: PlaceLabel;
  readonly container: HTMLElement | null;
  readonly sessions: PlaceSessions;
  readonly bridged: BridgedBrainContexts;
}

interface PanelGroup {
  readonly host: AgentChatHost;
  readonly pin: PlacePin;
  readonly label: PlaceLabel;
  readonly picked: readonly string[] | null;
  readonly sessions: PlaceSessions;
  readonly bridged: BridgedBrainContexts;
}

interface OpeningChat {
  readonly host: AgentChatHost;
  readonly threadId: string;
  readonly clickedAt: number;
  readonly joined: boolean;
  readonly list: 'held' | 'asked' | 'fresh';
  readonly onOpened: (() => void) | undefined;
}

interface OverlayBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface RecordedFocus {
  readonly element: HTMLElement;
  readonly selection: {
    readonly anchorNode: Node;
    readonly anchorOffset: number;
    readonly focusNode: Node;
    readonly focusOffset: number;
  } | null;
}

export type ParkedBox =
  | {
      readonly side: 'left' | 'right';
      readonly inset: number;
      readonly top: number;
      readonly bottom: number;
      readonly width: number;
    }
  | {
      readonly side: 'top' | 'bottom';
      readonly inset: number;
      readonly left: number;
      readonly right: number;
      readonly height: number;
    };

interface ParkedRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

const NO_BRIDGED_CONTEXTS: BridgedBrainContexts = {
  document: null,
  pageList: null,
  listedPageFilenames: undefined,
};

const PANEL_CLASS = 'flex min-h-0 flex-1 flex-col overflow-hidden';

function createPanelElement(): HTMLDivElement | null {
  if (typeof document === 'undefined') return null;
  const element = document.createElement('div');
  element.className = cn(PANEL_CLASS, 'relative');
  element.setAttribute('data-window-agent-panel', '');
  return element;
}

function recordFocus(panel: HTMLElement): RecordedFocus | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !panel.contains(active)) return null;
  const selection = document.getSelection();
  const { anchorNode, focusNode } = selection ?? {};
  return {
    element: active,
    selection:
      selection !== null &&
      anchorNode != null &&
      focusNode != null &&
      active.contains(anchorNode) &&
      active.contains(focusNode)
        ? {
            anchorNode,
            anchorOffset: selection.anchorOffset,
            focusNode,
            focusOffset: selection.focusOffset,
          }
        : null,
  };
}

function focusLostInMove(panel: HTMLElement): boolean {
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    active.closest('[inert],[data-slot="arrival-heading"]') !== null ||
    panel.contains(active)
  );
}

function restoreFocus(record: RecordedFocus): boolean {
  const { element, selection } = record;
  if (!element.isConnected) return true;
  if (element.closest('[inert],[hidden]') !== null) return false;
  element.focus({ preventScroll: true });
  if (selection === null || !selection.anchorNode.isConnected || !selection.focusNode.isConnected) {
    (element as TiptapEditorHTMLElement).editor?.view.focus();
    return true;
  }
  document
    .getSelection()
    ?.setBaseAndExtent(
      selection.anchorNode,
      selection.anchorOffset,
      selection.focusNode,
      selection.focusOffset,
    );
  return true;
}

function parkedStyleOf(box: ParkedBox): CSSProperties {
  switch (box.side) {
    case 'top':
      return {
        top: box.inset,
        left: box.left,
        right: box.right,
        height: box.height,
        maxHeight: `calc(100% - ${box.inset}px)`,
      };
    case 'bottom':
      return {
        bottom: box.inset,
        left: box.left,
        right: box.right,
        height: box.height,
        maxHeight: `calc(100% - ${box.inset}px)`,
      };
    case 'left':
      return { left: box.inset, top: box.top, bottom: box.bottom, width: box.width };
    case 'right':
      return { right: box.inset, top: box.top, bottom: box.bottom, width: box.width };
  }
}

function rectOf(container: HTMLElement): ParkedRect {
  const card = container.closest<HTMLElement>('[data-slot="pane-card"]') ?? container;
  const { left, right, top, bottom, width, height } = card.getBoundingClientRect();
  return {
    left,
    right: window.innerWidth - right,
    top,
    bottom: window.innerHeight - bottom,
    width,
    height,
  };
}

function parkedBoxOf(rect: ParkedRect, edge: DockEdge | undefined): ParkedBox {
  if (edge === 'top' || edge === 'bottom')
    return {
      side: edge,
      inset: rect[edge],
      left: rect.left,
      right: rect.right,
      height: rect.height,
    };
  const side = rect.right < rect.left ? 'right' : 'left';
  return { side, inset: rect[side], top: rect.top, bottom: rect.bottom, width: rect.width };
}

export function WindowAgentPanel({
  layer,
  leaving,
  settling,
  children,
}: {
  readonly layer: HTMLElement | null;
  readonly leaving: boolean;
  readonly settling: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  const [panel] = useState(createPanelElement);
  const router = useRouter();
  const [parking, setParking] = useState<HTMLElement | null>(null);
  const [slot, setSlot] = useState<LentSlot | null>(null);
  const [groups, setGroups] = useState<ReadonlyMap<AgentChatHost, PanelGroup>>(() => new Map());
  const [displayedHost, setDisplayedHost] = useState<AgentChatHost | null>(null);
  const [parkedRect, setParkedRect] = useState<ParkedRect | null>(null);
  const [placeholders, setPlaceholders] = useState(0);
  const [holdPlaceholder] = useState(() => () => {
    setPlaceholders((count) => count + 1);
    return () => setPlaceholders((count) => count - 1);
  });
  const focusRecordsRef = useRef(new Map<AgentChatHost, RecordedFocus>());
  const [lastShowing, setLastShowing] = useState(false);
  const liveHost = useAgentChatHost();
  const [level, setLevel] = useState<boolean | null>(null);
  const [placement, setPlacement] = useState<DockPaneLength | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [placeWindowState] = useState(() => {
    let remembered: DockPaneLength | null = null;
    return {
      setLevel,
      setPlacement(next: DockPaneLength) {
        if (sameDockPaneLength(remembered, next)) return;
        remembered = next;
        setPlacement(next);
        void window.okDesktop?.terminal
          ?.setDockState?.({ surface: 'agents-placement', placement: next })
          .then((result) => {
            if (result.ok) return;
            if (result.reason === 'ipc-unavailable') {
              console.warn(
                '[agent-panel] remembering the window panel side and width skipped during window teardown',
              );
            } else {
              console.error(
                `[agent-panel] remembering the window panel side and width failed: ${result.reason}`,
              );
            }
          })
          .catch((error: unknown) => {
            console.warn(
              '[agent-panel] remembering the window panel side and width failed:',
              error,
            );
          });
      },
    };
  });
  const windowState: WindowAgentPanelState = { level, placement, ...placeWindowState };
  const [lend] = useState(() => (next: LentSlot) => {
    setSlot((current) => mergeSlot(current, next));
  });
  const adopted = slot?.container ?? null;
  const shownHost = slot !== null && groups.has(slot.host) ? slot.host : displayedHost;
  if (slot !== null) {
    const group = groups.get(slot.host);
    if (
      group === undefined ||
      group.pin !== slot.pin ||
      group.label !== slot.label ||
      group.sessions !== slot.sessions ||
      group.bridged !== slot.bridged
    ) {
      const next = new Map(groups);
      next.set(slot.host, {
        host: slot.host,
        pin: slot.pin,
        label: slot.label,
        picked: null,
        sessions: slot.sessions,
        bridged: slot.bridged,
      });
      setGroups(next);
    }
    if (displayedHost !== slot.host && groups.has(slot.host)) setDisplayedHost(slot.host);
    if (lastShowing !== slot.sessions.isShowing) setLastShowing(slot.sessions.isShowing);
  }

  const [published, setPublished] = useState<ReadonlyMap<AgentChatHost, PublishedGroupTabs>>(
    () => new Map(),
  );
  const [order, setOrder] = useState<readonly TabKey[]>([]);
  const [guest, setGuest] = useState<TabKey | null>(null);
  const [restoring, setRestoring] = useState<RestoredTabs | 'reading' | 'done'>('reading');
  const [unsettled, setUnsettled] = useState<ReadonlySet<AgentChatHost>>(() => new Set());
  const [restoredOrder, setRestoredOrder] = useState<RestoredTabs | null>(null);
  const [restoredRecord, setRestoredRecord] = useState<RestoredTabs | null>(null);
  const [unresolved, setUnresolved] = useState<ReadonlySet<AgentChatHost>>(() => new Set());
  useEffect(() => {
    const read = window.okDesktop?.terminal?.getDockState;
    if (read === undefined) {
      setRestoring('done');
      return;
    }
    let cancelled = false;
    read()
      .then((state) => {
        if (!cancelled) setRestoring(restoredTabsOf(state.agentTabs?.record));
      })
      .catch((error: unknown) => {
        console.warn('[agent-panel] reading the window tabs to restore failed:', error);
        if (!cancelled) setRestoring('done');
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (slot !== null && typeof restoring === 'object') {
    const places = restoring.places.filter(
      (place) => place.host !== slot.host && !groups.has(place.host),
    );
    setRestoring('done');
    if (places.length > 0) {
      const next = new Map(groups);
      for (const place of places)
        next.set(place.host, {
          host: place.host,
          pin: place.pin,
          label: place.label,
          picked: place.picked,
          sessions: slot.sessions,
          bridged: NO_BRIDGED_CONTEXTS,
        });
      setGroups(next);
      setUnsettled(new Set(places.map((place) => place.host)));
      setRestoredOrder(restoring);
      setRestoredRecord(restoring);
    }
  }
  const [stripHostSeen, setStripHostSeen] = useState<AgentChatHost | null>(null);
  if (shownHost !== stripHostSeen) {
    setStripHostSeen(shownHost);
    if (stripHostSeen !== null && shownHost !== null) {
      const left = published.get(stripHostSeen);
      if (guest === null) {
        if (left?.tabs.some((tab) => tab.id === left.activeId) === true)
          setGuest(tabKey(stripHostSeen, left.activeId));
      } else if (tabKeyParts(guest).host === shownHost) setGuest(null);
    }
  }
  const publishedIds = new Map<AgentChatHost, readonly string[]>();
  for (const [host, tabs] of published)
    if (groups.has(host))
      publishedIds.set(
        host,
        tabs.tabs.map((tab) => tab.id),
      );
  const windowOrder = mergeWindowOrder(
    restoredOrder === null ? order : restoredOrder.order,
    publishedIds,
  );
  const guestHost = guest === null ? null : tabKeyParts(guest).host;
  const guestOwner =
    guest !== null &&
    guestHost !== null &&
    guestHost !== shownHost &&
    groups.has(guestHost) &&
    windowOrder.includes(guest)
      ? guestHost
      : null;
  const listedBrains = useListedLocalBrains(
    [...groups.values()].some(({ pin }) => pin.shown?.kind === 'local'),
  );
  const labels = new Map<AgentChatHost, PlaceLabel>();
  for (const [host, ids] of publishedIds) {
    const group = groups.get(host);
    if (group === undefined || ids.length === 0) continue;
    const { shown } = group.pin;
    const listed =
      shown?.kind === 'local'
        ? listedBrains?.find((brain) => brain.id === shown.brain.brainId)
        : undefined;
    labels.set(host, { ...group.label, brain: listed?.name ?? group.label.brain });
  }
  const brains = tabBrains(labels);
  const totalTabs = windowOrder.length;
  const guestKeys = new Map(windowOrder.map((key) => [guestTabId(key), key]));

  const [bindingHost] = useState(
    () => (host: AgentChatHost, outcome: 'bound' | 'binding' | 'unreachable') => {
      setUnsettled((current) => {
        if (current.has(host) === (outcome === 'binding')) return current;
        const next = new Set(current);
        if (outcome === 'binding') next.add(host);
        else next.delete(host);
        return next;
      });
      setUnresolved((current) => {
        if (current.has(host) === (outcome === 'unreachable')) return current;
        const next = new Set(current);
        if (outcome === 'unreachable') next.add(host);
        else next.delete(host);
        return next;
      });
    },
  );

  const tabsPending = (host: AgentChatHost) => {
    if (unresolved.has(host)) return false;
    if (unsettled.has(host) || published.get(host)?.restoring === true) return true;
    const group = groups.get(host);
    if (group === undefined) return false;
    const count = publishedIds.get(host)?.length ?? 0;
    const client = getAgentThreadClient(group.pin.shown, group.pin.view);
    if (count === 0 && client.getListStatus() !== 'loaded') return true;
    return client.getOpenTabs().length > count;
  };

  const reportedTabsRef = useRef<string | null>(null);
  useEffect(() => {
    if (restoring !== 'done') return;
    const keptIds = new Map(publishedIds);
    for (const host of groups.keys()) {
      if ((publishedIds.get(host)?.length ?? 0) > 0) continue;
      if (!unresolved.has(host) && !tabsPending(host)) continue;
      const ids = (restoredRecord?.order ?? []).flatMap((key) => {
        const parts = tabKeyParts(key);
        return parts.host === host ? [parts.id] : [];
      });
      if (ids.length > 0) keptIds.set(host, ids);
    }
    const kept = (restoredRecord?.order ?? []).filter((key) => {
      const host = tabKeyParts(key).host;
      return keptIds.has(host) && (publishedIds.get(host)?.length ?? 0) === 0;
    });
    const base = [...order];
    for (const key of kept)
      base.splice(Math.min(restoredRecord?.order.indexOf(key) ?? base.length, base.length), 0, key);
    const reportOrder = mergeWindowOrder(
      restoredOrder === null ? base : restoredOrder.order,
      keptIds,
    );
    const tabs = {
      held: [...groups.keys()],
      chats: reportOrder.map((key) => {
        const { host, id } = tabKeyParts(key);
        return { host, threadId: id };
      }),
      record: {
        order: reportOrder,
        guest: restoredOrder !== null ? restoredOrder.guest : guestOwner === null ? null : guest,
        places: [...groups.values()].map(({ host, pin, label, picked }) => ({
          host,
          pin,
          label,
          picked: picked !== null,
        })),
      },
    };
    const text = JSON.stringify(tabs);
    if (reportedTabsRef.current === text) return;
    reportedTabsRef.current = text;
    void window.okDesktop?.terminal
      ?.setDockState?.({ surface: 'agents-tabs', tabs })
      .catch((error: unknown) => {
        console.warn('[agent-panel] remembering the window tabs failed:', error);
      });
  });

  const loggedHeldRef = useRef<string | null>(null);
  useEffect(() => {
    const held = [...groups.values()].map((group) => ({
      host: group.host,
      brain: group.label.brain,
    }));
    const line = JSON.stringify({ shown: shownHost, held });
    if (loggedHeldRef.current === line) return;
    loggedHeldRef.current = line;
    console.debug('[agent-panel] held brains', { shown: shownHost, held });
  });

  const [publishers] = useState(() => new Map<AgentChatHost, (tabs: PublishedGroupTabs) => void>());
  const publisherFor = (host: AgentChatHost) => {
    const existing = publishers.get(host);
    if (existing !== undefined) return existing;
    const publish = (tabs: PublishedGroupTabs) => {
      setPublished((current) =>
        samePublished(current.get(host), tabs) ? current : new Map(current).set(host, tabs),
      );
    };
    publishers.set(host, publish);
    return publish;
  };

  const [tabToFocus, setTabToFocus] = useState<TabKey | null>(null);
  useEffect(() => {
    if (tabToFocus === null) return;
    if (tabToFocus !== guest) {
      setTabToFocus(null);
      return;
    }
    const shownTab = Array.from(
      document.querySelectorAll<HTMLElement>(
        `[role="tab"][data-tab-id="${CSS.escape(guestTabId(tabToFocus))}"]`,
      ),
    ).find((tab) => tab.checkVisibility() && tab.closest('[inert]') === null);
    if (shownTab === undefined) return;
    shownTab.focus();
    setTabToFocus(null);
  });

  const [chatToFocus, setChatToFocus] = useState<TabKey | null>(null);
  useEffect(() => {
    if (chatToFocus === null) return;
    const { host, id } = tabKeyParts(chatToFocus);
    const tabs = published.get(host);
    if (tabs === undefined || !windowOrder.includes(chatToFocus)) {
      setChatToFocus(null);
      return;
    }
    if (tabs.activeId === id && tabs.actions.focus(id)) setChatToFocus(null);
  });

  const [awaitedGuest, setAwaitedGuest] = useState<TabKey | null>(null);
  const activateKey = (key: TabKey | null) => {
    setAwaitedGuest(null);
    setChatToFocus(null);
    if (key === null) {
      setGuest(null);
      return;
    }
    const { host, id } = tabKeyParts(key);
    setGuest(host === shownHost ? null : key);
    published.get(host)?.actions.select(id);
  };

  useEffect(() => {
    if (awaitedGuest === null) return;
    if (!groups.has(tabKeyParts(awaitedGuest).host)) setAwaitedGuest(null);
    else if (windowOrder.includes(awaitedGuest)) activateKey(awaitedGuest);
  });

  const [, setRestoreProgress] = useState(0);
  useEffect(() => {
    if (restoredOrder === null) return;
    const stops = restoredOrder.places.flatMap((place) => {
      const group = groups.get(place.host);
      if (group === undefined) return [];
      return [
        getAgentThreadClient(group.pin.shown, group.pin.view).subscribe(() =>
          setRestoreProgress((progress) => progress + 1),
        ),
      ];
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, [restoredOrder, groups]);

  useEffect(() => {
    if (restoredOrder !== null) {
      if (unsettled.size > 0) return;
      if (restoredOrder.places.some((place) => tabsPending(place.host))) return;
      setRestoredOrder(null);
      setOrder(windowOrder);
      if (restoredOrder.guest !== null && windowOrder.includes(restoredOrder.guest))
        activateKey(restoredOrder.guest);
      else if (guest === null && awaitedGuest === null && shownHost !== null) {
        const first = windowOrder[0];
        if (first && !publishedIds.get(shownHost)?.length) activateKey(first);
      }
      return;
    }
    if ([...groups.keys()].some(tabsPending)) return;
    if (!sameOrder(windowOrder, order)) setOrder(windowOrder);
  });

  const [letGo] = useState(() => (hosts: readonly AgentChatHost[]) => {
    setGroups((current) => {
      const next = new Map(current);
      for (const host of hosts) {
        next.delete(host);
        focusRecordsRef.current.delete(host);
      }
      return next;
    });
    setPublished((current) => {
      const next = new Map(current);
      for (const host of hosts) {
        next.delete(host);
        publishers.delete(host);
      }
      return next;
    });
    for (const host of hosts) bindingHost(host, 'bound');
  });

  const [opening, setOpening] = useState<OpeningChat | null>(null);
  const refuseOpening = (refused: OpeningChat, reason: unknown) => {
    console.warn('[agent-panel] a chat of another brain could not be opened:', reason);
    setOpening(null);
    if (
      refused.joined &&
      refused.host !== shownHost &&
      refused.host !== liveHost &&
      (published.get(refused.host)?.tabs.length ?? 0) === 0
    )
      letGo([refused.host]);
    toast.show({ title: t`Couldn't open the chat. Try again.`, tone: 'error' });
  };
  const joinPlace = useEffectEvent((asked: OpeningChat, place: ReachedChatPlace) => {
    if (opening !== asked) return;
    const sessions = slot?.sessions ?? groups.values().next().value?.sessions;
    if (sessions === undefined) return;
    const { pin, name, threadUrl } = place;
    const client = getAgentThreadClient(pin.shown, pin.view);
    const held = groups.has(asked.host);
    bindingHost(asked.host, 'bound');
    setOpening({ ...asked, joined: true });
    if (asked.host === liveHost) return;
    if (!held) client.showOnlyPickedChats([]);
    client.showAt(threadUrl);
    client.stepAside();
    if (held) return;
    const placeName = placeKey(place.place);
    setGroups(
      new Map(groups).set(asked.host, {
        host: asked.host,
        pin,
        label: {
          brain: name ?? t`Home`,
          place: placeName,
          workspace:
            slot?.label.place === placeName
              ? slot.label.workspace
              : place.place.host === 'device'
                ? thisComputerLabel(globalThis.window?.okDesktop?.platform, t)
                : knownWorkspaceName(place.place),
        },
        picked: [],
        sessions,
        bridged: NO_BRIDGED_CONTEXTS,
      }),
    );
  });
  const cannotJoin = useEffectEvent((asked: OpeningChat, reason: unknown) => {
    if (opening === asked) refuseOpening(asked, reason);
  });
  useEffect(() => {
    if (opening === null || opening.joined) return;
    let cancelled = false;
    reachChatPlace(opening.host).then(
      (place) => {
        if (!cancelled) joinPlace(opening, place);
      },
      (error: unknown) => {
        if (!cancelled) cannotJoin(opening, error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [opening]);
  const askForFreshList = useEffectEvent((asked: OpeningChat) => {
    const group = groups.get(asked.host);
    if (group === undefined) return;
    getAgentThreadClient(group.pin.shown, group.pin.view)
      .refreshThreads()
      .then(
        () => setOpening((current) => (current === asked ? { ...asked, list: 'fresh' } : current)),
        (error: unknown) => cannotJoin(asked, error),
      );
  });
  useEffect(() => {
    if (opening?.list === 'asked') askForFreshList(opening);
  }, [opening]);
  const openChat = (host: AgentChatHost, threadId: string, onOpened?: () => void) => {
    setOpening({
      host,
      threadId,
      clickedAt: clickStamp(),
      joined: groups.has(host) && !unresolved.has(host),
      list: 'held',
      onOpened,
    });
  };
  const followOpening = useEffectEvent(() => {
    if (opening === null) return;
    const { host, threadId, clickedAt, list } = opening;
    const key = tabKey(host, threadId);
    if (windowOrder.includes(key)) {
      setOpening(null);
      opening.onOpened?.();
      activateKey(key);
      setChatToFocus(key);
      return;
    }
    const group = groups.get(host);
    if (group === undefined || !opening.joined) return;
    const client = getAgentThreadClient(group.pin.shown, group.pin.view);
    const status = client.getListStatus();
    if (unresolved.has(host) || status === 'unreachable') refuseOpening(opening, status);
    else if (status !== 'loaded' || list === 'asked') return;
    else if (client.getThread(threadId) !== null) client.openChat(threadId, clickedAt);
    else if (list === 'held') setOpening({ ...opening, list: 'asked' });
    else refuseOpening(opening, 'the chat is gone');
  });
  useEffect(() => {
    if (opening === null) return;
    followOpening();
    const group = groups.get(opening.host);
    if (group === undefined) return;
    const client = getAgentThreadClient(group.pin.shown, group.pin.view);
    const release = holdAgentThreadClient(client);
    const unsubscribe = client.subscribe(() => followOpening());
    return () => {
      unsubscribe();
      release();
    };
  });

  const [chatToOpen, setChatToOpen] = useState<OkHeldChat | null>(null);
  const openHeldChat = useEffectEvent((chat: OkHeldChat) => {
    setChatToOpen(null);
    const key = windowOrder.find(
      (candidate) =>
        tabKeyParts(candidate).host === chat.host && tabKeyParts(candidate).id === chat.threadId,
    );
    if (key !== undefined && chat.host !== shownHost && slot !== null) {
      if (!slot.sessions.visible) slot.sessions.onVisibleChange(true);
      activateKey(key);
      return;
    }
    const group = [...groups.values()].find((candidate) => candidate.host === chat.host);
    if (
      group !== undefined &&
      group.host !== shownHost &&
      slot !== null &&
      tabsPending(group.host)
    ) {
      setChatToOpen(chat);
      return;
    }
    if (group !== undefined && group.picked !== null && slot !== null) {
      if (!slot.sessions.visible) slot.sessions.onVisibleChange(true);
      openChat(group.host, chat.threadId);
      return;
    }
    const target = chatTargetOf(group, chat.threadId);
    if (target === null) {
      console.warn('[agent-panel] a held chat to open is not a place in this window:', chat);
      return;
    }
    void goToWindowTarget(router, target);
  });
  useEffect(() => {
    if (chatToOpen === null) return;
    const returned = windowOrder.some(
      (key) =>
        tabKeyParts(key).host === chatToOpen.host && tabKeyParts(key).id === chatToOpen.threadId,
    );
    const group = [...groups.values()].find((candidate) => candidate.host === chatToOpen.host);
    if (!returned && group !== undefined && tabsPending(group.host)) return;
    setChatToOpen(null);
    openHeldChat(chatToOpen);
  });
  useEffect(() => window.okDesktop?.agents?.onOpenHeldChat?.((chat) => openHeldChat(chat)), []);

  useEffect(() => {
    if (
      guest === null ||
      awaitedGuest !== null ||
      windowOrder.includes(guest) ||
      tabsPending(tabKeyParts(guest).host)
    )
      return;
    const previousIndex = order.indexOf(guest);
    const before = previousIndex === -1 ? [] : order.slice(0, previousIndex).reverse();
    const after = previousIndex === -1 ? [] : order.slice(previousIndex + 1);
    const fallback = [...before, ...after].find((key) => windowOrder.includes(key)) ?? null;
    activateKey(fallback);
  });

  const [overlayBox, setOverlayBox] = useState<OverlayBox | null>(null);
  const [outlet, setOutlet] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (panel === null) return;
    if (outlet === null) {
      setOverlayBox(null);
      return;
    }
    const measure = () => {
      const within = panel.getBoundingClientRect();
      const box = outlet.getBoundingClientRect();
      setOverlayBox((current) => {
        const next = {
          left: box.left - within.left,
          top: box.top - within.top,
          width: box.width,
          height: box.height,
        };
        return current !== null &&
          current.left === next.left &&
          current.top === next.top &&
          current.width === next.width &&
          current.height === next.height
          ? current
          : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(outlet);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [panel, outlet]);

  const guestDescriptor = (key: TabKey): TerminalTabDescriptor | null => {
    const { host, id } = tabKeyParts(key);
    const group = groups.get(host);
    const tab = published.get(host)?.tabs.find((listed) => listed.id === id);
    if (group === undefined || tab === undefined) return null;
    const pinned: PinnedPlace = { live: host === liveHost, ...group.pin };
    const brain = brains.get(host);
    return {
      id: guestTabId(key),
      label: tab.label,
      panelId: id,
      ...(brain === undefined ? {} : { brain }),
      icon: (
        <PinnedPlaceContext value={pinned}>
          <GuestTabIcon threadId={tab.threadId} />
        </PinnedPlaceContext>
      ),
      tooltip: (
        <PinnedPlaceContext value={pinned}>
          <GuestTabPeek threadId={tab.threadId} label={tab.label} brain={brain?.fullName} />
        </PinnedPlaceContext>
      ),
      srStatus: (
        <PinnedPlaceContext value={pinned}>
          <GuestTabStatus threadId={tab.threadId} />
        </PinnedPlaceContext>
      ),
    };
  };

  const windowThreadIds = new Set(
    [...published].flatMap(([host, { tabs }]) =>
      groups.has(host) ? tabs.map((tab) => tab.threadId) : [],
    ),
  );
  const restoringTabs = restoredOrder?.order.map(tabKeyParts) ?? [];
  const bindingFor = (host: AgentChatHost): WindowTabsBinding => ({
    publish: publisherFor(host),
    brain: brains.get(host),
    otherTabs: totalTabs - (publishedIds.get(host)?.length ?? 0),
    restoringOtherTabs:
      guest === null &&
      (restoring === 'reading' ||
        restoringTabs.some((tab) => tab.host !== host && tabsPending(tab.host))),
    overlaid: host === guestOwner && overlayBox !== null,
    guestActiveId:
      host === shownHost && guestOwner !== null && guest !== null ? guestTabId(guest) : null,
    labelTabId: (sessionId) =>
      host === guestOwner ? guestTabId(tabKey(host, sessionId)) : sessionId,
    compose: (own) => {
      const ids = new Map(publishedIds);
      ids.set(
        host,
        own.map((descriptor) => descriptor.id),
      );
      const byId = new Map(own.map((descriptor) => [descriptor.id, descriptor]));
      return mergeWindowOrder(order, ids).flatMap((key) => {
        const parts = tabKeyParts(key);
        const descriptor = parts.host === host ? byId.get(parts.id) : guestDescriptor(key);
        return descriptor === undefined || descriptor === null ? [] : [descriptor];
      });
    },
    isGuest: (id) => guestKeys.has(id),
    selectGuest: (id) => {
      setOpening(null);
      activateKey(guestKeys.get(id) ?? null);
    },
    focusChat: (id) => setChatToFocus(guestKeys.get(id) ?? null),
    closeGuest: (id) => {
      const key = guestKeys.get(id);
      if (key === undefined) return;
      const closed = tabKeyParts(key);
      if (key === guest) activateKey(neighbourOf(windowOrder, key));
      published.get(closed.host)?.actions.close(closed.id);
    },
    renameGuest: (id, label) => {
      const key = guestKeys.get(id);
      if (key === undefined) return;
      const renamed = tabKeyParts(key);
      published.get(renamed.host)?.actions.rename(renamed.id, label);
    },
    reorder: (ids) => {
      const keys = ids.map((id) => guestKeys.get(id) ?? tabKey(host, id));
      setOrder(keys);
      for (const [groupHost, tabs] of published) {
        const next = keys.flatMap((key) => {
          const parts = tabKeyParts(key);
          return parts.host === groupHost ? [parts.id] : [];
        });
        if (next.some((id, index) => tabs.tabs[index]?.id !== id)) tabs.actions.reorder(next);
      }
    },
    selectOwn: (id) => {
      setOpening(null);
      setChatToFocus(null);
      if (host !== shownHost) {
        setAwaitedGuest(tabKey(host, id));
        return;
      }
      setAwaitedGuest(null);
      setGuest(null);
    },
    selectNeighbourOf: (id) => {
      const neighbour = neighbourOf(windowOrder, tabKey(host, id));
      activateKey(neighbour);
      setTabToFocus(neighbour);
    },
    setOutlet,
    pickedThreadIds: groups.get(host)?.picked ?? null,
    openThreadIds: windowThreadIds,
    guestThreadId:
      guestOwner === null || guest === null
        ? null
        : (published.get(guestOwner)?.tabs.find((tab) => tab.id === tabKeyParts(guest).id)
            ?.threadId ?? null),
    openChat,
    historyOpen: historyOpen && host === shownHost,
    setHistoryOpen,
  });

  useLayoutEffect(() => {
    if (!leaving || panel === null || displayedHost === null || displayedHost !== liveHost) return;
    const record = recordFocus(panel);
    if (record !== null) focusRecordsRef.current.set(guestOwner ?? displayedHost, record);
  }, [leaving, panel, displayedHost, liveHost, guestOwner]);

  const parkingRef = useRef<HTMLElement | null>(null);
  const presentedHostRef = useRef<AgentChatHost | null>(null);
  const [withdraw] = useState(() => (container: HTMLElement | null, host: AgentChatHost) => {
    setSlot((current) => (current?.host === host ? null : current));
    if (panel === null || parkingRef.current === null) return;
    const presenting = presentedHostRef.current ?? host;
    if (!focusRecordsRef.current.has(presenting)) {
      const record = recordFocus(panel);
      if (record !== null) focusRecordsRef.current.set(presenting, record);
    }
    if (container !== null && panel.parentElement === container) {
      setParkedRect(rectOf(container));
      moveHostPreservingScroll(panel, parkingRef.current, true);
    }
  });
  useLayoutEffect(() => {
    parkingRef.current = parking;
  }, [parking]);

  const adoptingHost = slot?.host ?? null;
  useLayoutEffect(() => {
    if (panel === null || adopted === null || adoptingHost === null) return;
    if (panel.parentElement !== adopted) moveHostPreservingScroll(panel, adopted, true);
    setParkedRect(null);
    return observeHostScrollRestore(panel, adopted);
  }, [panel, adopted, adoptingHost]);

  const presentedHost = guestOwner ?? shownHost;
  useLayoutEffect(() => {
    presentedHostRef.current = presentedHost;
  });
  useLayoutEffect(() => {
    if (
      panel === null ||
      leaving ||
      settling ||
      adopted === null ||
      shownHost === null ||
      presentedHost === null ||
      shownHost !== liveHost ||
      (presentedHost !== shownHost && overlayBox === null)
    )
      return;
    const record = focusRecordsRef.current.get(presentedHost);
    if (record === undefined) return;
    if (focusLostInMove(panel) && !restoreFocus(record)) return;
    focusRecordsRef.current.delete(presentedHost);
  }, [panel, leaving, settling, adopted, shownHost, presentedHost, liveHost, overlayBox]);

  useEffect(() => {
    const held = [...groups.values()]
      .filter(
        (group) =>
          group.host !== shownHost &&
          group.host !== liveHost &&
          group.host !== opening?.host &&
          !unsettled.has(group.host),
      )
      .map((group) => ({
        host: group.host,
        client: getAgentThreadClient(group.pin.shown, group.pin.view),
      }));
    const releaseClosed = () => {
      const released = held.filter(
        ({ host, client }) =>
          published.get(host)?.restoring === false &&
          !published.get(host)?.hasDraft &&
          published.get(host)?.tabs.length === 0 &&
          client.getOpenTabs().length === 0,
      );
      if (released.length > 0) letGo(released.map(({ host }) => host));
    };
    releaseClosed();
    const unsubscribes = held.map(({ client }) => client.subscribe(releaseClosed));
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [groups, shownHost, liveHost, published, letGo, unsettled, opening]);

  const parkedBox = parkedRect === null ? null : parkedBoxOf(parkedRect, placement?.edge);
  const parkedShown =
    adopted === null &&
    parkedBox !== null &&
    lastShowing &&
    (leaving || settling || placeholders > 0 || (slot !== null && slot.container === null));

  return (
    <>
      <WindowAgentPanelStateContext value={windowState}>
        <SlotWithdrawContext value={withdraw}>
          <SlotLendContext value={lend}>
            <PlaceholderHoldContext value={holdPlaceholder}>
              <ParkedPanelContext value={parkedShown ? parkedBox : null}>
                {children}
              </ParkedPanelContext>
            </PlaceholderHoldContext>
          </SlotLendContext>
        </SlotWithdrawContext>
      </WindowAgentPanelStateContext>
      {layer === null
        ? null
        : createPortal(
            <PaneCard
              pane="agents"
              inert
              aria-hidden="true"
              data-window-agent-panel-parking=""
              className={cn('fixed z-30', !parkedShown && 'invisible')}
              style={parkedBox === null ? undefined : parkedStyleOf(parkedBox)}
            >
              <div ref={setParking} className={PANEL_CLASS} />
            </PaneCard>,
            layer,
          )}
      {panel === null
        ? null
        : [...groups.values()].map((group) => (
            <PanelGroupHost
              key={group.host}
              panel={panel}
              group={group}
              live={group.host === liveHost}
              displayed={group.host === shownHost}
              overlay={group.host === guestOwner ? overlayBox : null}
              liveSessions={slot?.sessions ?? null}
              windowTabs={bindingFor(group.host)}
              binding={unsettled.has(group.host)}
              onBinding={bindingHost}
            />
          ))}
    </>
  );
}

function useHeldPlaceAddress(
  group: PanelGroup,
  client: AgentThreadClient,
  live: boolean,
  binding: boolean,
  onBinding: (host: AgentChatHost, outcome: 'bound' | 'binding' | 'unreachable') => void,
): void {
  const bound = useEffectEvent(() => onBinding(group.host, 'bound'));
  const rebind = useEffectEvent(() => onBinding(group.host, 'binding'));
  const unreachable = useEffectEvent(() => onBinding(group.host, 'unreachable'));
  const holdAt = useEffectEvent((url: string) => {
    client.showAt(url);
    if (!live) client.stepAside();
  });
  const { host, pin } = group;
  useEffect(() => {
    if (live || binding) return;
    let latest = 0;
    const unsubscribe = subscribeWindowReportTaken(() => {
      latest += 1;
      const asked = latest;
      heldPlaceEndpoint(host, pin.shown, pin.view).then(
        (endpoint) => {
          if (asked !== latest || endpoint === null) return;
          if (client.getThreadScope() !== endpoint.threadUrl) rebind();
        },
        (error: unknown) => {
          console.warn('[agent-panel] reaching a held brain again failed:', error);
        },
      );
    });
    return () => {
      latest = Number.NaN;
      unsubscribe();
    };
  }, [client, host, pin, live, binding]);
  useEffect(() => {
    if (!binding) return;
    let cancelled = false;
    let stopWatching = () => {};
    heldPlaceEndpoint(host, pin.shown, pin.view).then(
      (endpoint) => {
        if (cancelled) return;
        if (endpoint === null) {
          bound();
          return;
        }
        holdAt(endpoint.threadUrl);
        const check = () => {
          if (client.getListStatus() === 'loaded') bound();
        };
        stopWatching = client.subscribe(check);
        check();
      },
      (error: unknown) => {
        console.warn('[agent-panel] reaching a held brain failed:', error);
        if (!cancelled) unreachable();
      },
    );
    return () => {
      cancelled = true;
      stopWatching();
    };
  }, [client, host, pin, binding]);
}

function useHeldPlaceBanners(host: AgentChatHost, client: AgentThreadClient, live: boolean): void {
  useEffect(() => {
    const notifications = window.okDesktop?.notifications;
    if (live || notifications === undefined) return;
    return startAgentSessionBanners({
      source: client,
      notifications: {
        show: (request) => notifications.show({ ...request, host }),
        withdraw: (subject) => notifications.withdraw(subject, host),
      },
      isFocused: () => document.hasFocus(),
    });
  }, [client, host, live]);
}

interface RestoredPlace {
  readonly host: AgentChatHost;
  readonly pin: PlacePin;
  readonly label: PlaceLabel;
  readonly picked: readonly string[] | null;
}

interface RestoredTabs {
  readonly order: readonly TabKey[];
  readonly guest: TabKey | null;
  readonly places: readonly RestoredPlace[];
}

const NOTHING_TO_RESTORE: RestoredTabs = { order: [], guest: null, places: [] };

function restoredTabsOf(record: unknown): RestoredTabs {
  if (typeof record !== 'object' || record === null) return NOTHING_TO_RESTORE;
  const order: unknown = Reflect.get(record, 'order');
  const guest: unknown = Reflect.get(record, 'guest');
  const places: unknown = Reflect.get(record, 'places');
  if (!Array.isArray(order) || !Array.isArray(places)) return NOTHING_TO_RESTORE;
  const keys = order.filter((key): key is TabKey => typeof key === 'string');
  const chatsOf = (host: string) =>
    keys.map(tabKeyParts).flatMap((parts) => (parts.host === host ? [parts.id] : []));
  return {
    order: keys,
    guest: typeof guest === 'string' ? (guest as TabKey) : null,
    places: places.flatMap((place: unknown) => {
      if (typeof place !== 'object' || place === null) return [];
      const host: unknown = Reflect.get(place, 'host');
      const pin: unknown = Reflect.get(place, 'pin');
      const label: unknown = Reflect.get(place, 'label');
      if (typeof host !== 'string' || typeof pin !== 'object' || pin === null) return [];
      if (typeof label !== 'object' || label === null) return [];
      return [
        {
          host: host as AgentChatHost,
          pin: pin as PlacePin,
          label: label as PlaceLabel,
          picked: Reflect.get(place, 'picked') === true ? chatsOf(host) : null,
        },
      ];
    }),
  };
}

export interface WindowAgentPanelState {
  readonly level: boolean | null;
  readonly placement: DockPaneLength | null;
  readonly setLevel: (level: boolean) => void;
  readonly setPlacement: (placement: DockPaneLength) => void;
}

const WindowAgentPanelStateContext = createContext<WindowAgentPanelState | null>(null);

export function useWindowAgentPanelState(): WindowAgentPanelState | null {
  return use(WindowAgentPanelStateContext);
}

const SlotLendContext = createContext<((slot: LentSlot) => void) | null>(null);
const SlotWithdrawContext = createContext<
  ((container: HTMLElement | null, host: AgentChatHost) => void) | null
>(null);

const PlaceholderHoldContext = createContext<(() => () => void) | null>(null);

const ParkedPanelContext = createContext<ParkedBox | null>(null);

export function useParkedAgentsPanel(): ParkedBox | null {
  return use(ParkedPanelContext);
}

export function AgentsPanelPlaceholder() {
  const hold = use(PlaceholderHoldContext);
  useLayoutEffect(() => hold?.(), [hold]);
  return null;
}

function shallowEqual(a: object, b: object): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) => Object.is(Reflect.get(a, key), Reflect.get(b, key)) && Object.hasOwn(b, key),
  );
}

function samePin(a: PlacePin, b: PlacePin): boolean {
  return a.shown === b.shown && a.view === b.view && sameBrain(a.brain, b.brain);
}

function sameLabel(a: PlaceLabel, b: PlaceLabel): boolean {
  return a.brain === b.brain && a.place === b.place && a.workspace === b.workspace;
}

function mergeSlot(current: LentSlot | null, next: LentSlot): LentSlot {
  if (current === null || current.host !== next.host) return next;
  const pin = samePin(current.pin, next.pin) ? current.pin : next.pin;
  const label = sameLabel(current.label, next.label) ? current.label : next.label;
  const sessions = shallowEqual(current.sessions, next.sessions) ? current.sessions : next.sessions;
  const bridged = shallowEqual(current.bridged, next.bridged) ? current.bridged : next.bridged;
  if (
    current.container === next.container &&
    pin === current.pin &&
    label === current.label &&
    sessions === current.sessions &&
    bridged === current.bridged
  )
    return current;
  return { host: next.host, container: next.container, pin, label, sessions, bridged };
}

function sameBrain(a: Brain | null, b: Brain | null): boolean {
  return a === b || (a !== null && b !== null && shallowEqual(a, b));
}

function GuestTabIcon({ threadId }: { readonly threadId: string }) {
  return <ThreadTabIcon info={useAgentThread(threadId)?.info} threadId={threadId} />;
}

function GuestTabPeek({
  threadId,
  label,
  brain,
}: {
  readonly threadId: string;
  readonly label: string;
  readonly brain: string | undefined;
}) {
  const info = useAgentThread(threadId)?.info;
  if (info === undefined) return label;
  return (
    <ThreadTabPeek
      info={info}
      threadId={threadId}
      label={label}
      {...(brain === undefined ? {} : { brain })}
    />
  );
}

function GuestTabStatus({ threadId }: { readonly threadId: string }) {
  const info = useAgentThread(threadId)?.info;
  return info === undefined ? null : (
    <ThreadTabScreenReaderStatus info={info} threadId={threadId} />
  );
}

function PanelGroupHost({
  panel,
  group,
  live,
  displayed,
  overlay,
  liveSessions,
  windowTabs,
  binding,
  onBinding,
}: {
  readonly panel: HTMLElement;
  readonly group: PanelGroup;
  readonly live: boolean;
  readonly displayed: boolean;
  readonly overlay: OverlayBox | null;
  readonly liveSessions: PlaceSessions | null;
  readonly windowTabs: WindowTabsBinding;
  readonly binding: boolean;
  readonly onBinding: (host: AgentChatHost, outcome: 'bound' | 'binding' | 'unreachable') => void;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const client = getAgentThreadClient(group.pin.shown, group.pin.view);
  const { picked } = group;
  useEffect(() => {
    if (picked !== null) client.showOnlyPickedChats(picked);
  }, [client, picked]);
  useEffect(() => holdAgentThreadClient(client), [client]);
  useHeldPlaceAddress(group, client, live, binding, onBinding);
  useHeldPlaceBanners(group.host, client, live);
  const router = useRouter();
  const followLinkIntoItsBrain = useEffectEvent((event: MouseEvent) => {
    const brain = brainIdentityOf(group.pin.shown);
    if (live || brain === null || event.button !== (event.type === 'auxclick' ? 1 : 0)) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const link = heldChatLinkOf(anchor);
    if (link === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.detail > 1) return;
    let accepted = false;
    void goToBrain(router, brain, {
      focus: 'stay',
      ...(link.kind === 'route' ? { hash: link.hash } : {}),
      onAccepted: () => {
        accepted = true;
      },
    }).then(() => {
      if (link.kind !== 'file') return;
      const isTarget = (shown: ShownBrain | null) => {
        const arrived = brainIdentityOf(shown);
        return arrived !== null && brainKey(arrived) === brainKey(brain);
      };
      if (isTarget(getShownBrain())) {
        openChatFileLink(link.file);
        return;
      }
      if (!accepted) return;
      const stop = subscribeShownBrain(() => {
        const shown = getShownBrain();
        if (isTarget(shown)) openChatFileLink(link.file);
        else if (shown === null) return;
        stop();
      });
    });
  });
  useEffect(() => {
    if (container === null) return;
    container.addEventListener('click', followLinkIntoItsBrain, true);
    container.addEventListener('auxclick', followLinkIntoItsBrain, true);
    return () => {
      container.removeEventListener('click', followLinkIntoItsBrain, true);
      container.removeEventListener('auxclick', followLinkIntoItsBrain, true);
    };
  }, [container]);
  const pinned: PinnedPlace = { live, ...group.pin };
  const bridged = live ? group.bridged : NO_BRIDGED_CONTEXTS;
  const held = !live || !displayed;
  const [wasHeld, setWasHeld] = useState(held);
  const [returning, setReturning] = useState(false);
  if (wasHeld !== held) {
    setWasHeld(held);
    setReturning(!held);
  }
  const shownAgain = returning && group.sessions.isShowing;
  useEffect(() => {
    if (shownAgain) setReturning(false);
  }, [shownAgain]);
  const presented = displayed || overlay !== null;
  const heldPages = useHeldPlacePages({
    client,
    shown: group.pin.shown,
    live,
    presented: presented && liveSessions?.visible === true,
    pageList: group.bridged.pageList,
    listedPageFilenames: group.bridged.listedPageFilenames,
  });
  const routed =
    live || liveSessions === null
      ? {}
      : {
          onVisibleChange: liveSessions.onVisibleChange,
          onRequestEditorFocus: liveSessions.onRequestEditorFocus,
        };
  return (
    <>
      {createPortal(
        <div
          ref={setContainer}
          inert={!presented}
          aria-hidden={presented ? undefined : true}
          data-agent-panel-place={group.host}
          className={cn(
            PANEL_CLASS,
            !displayed && 'absolute',
            !presented && 'invisible inset-0',
            overlay !== null && !displayed && 'z-10',
          )}
          style={
            overlay === null || displayed
              ? undefined
              : ({
                  left: overlay.left,
                  top: overlay.top,
                  width: overlay.width,
                  height: overlay.height,
                } satisfies CSSProperties)
          }
        />,
        panel,
      )}
      {container === null ? null : (
        <PinnedPlaceContext value={pinned}>
          <DocumentContextBridge value={bridged.document}>
            <PageListContextBridge
              value={bridged.pageList}
              listedFilenames={bridged.listedPageFilenames}
            >
              <HeldPlacePagesContext value={heldPages}>
                <SessionsHostRegion
                  surface="agents-panel"
                  {...group.sessions}
                  {...routed}
                  {...(held ? { chatLaunches: null, selectedShortcut: undefined } : {})}
                  container={container}
                  revealFocusHold={group.sessions.revealFocusHold === true || returning}
                  held={held}
                  windowTabs={windowTabs}
                />
              </HeldPlacePagesContext>
            </PageListContextBridge>
          </DocumentContextBridge>
        </PinnedPlaceContext>
      )}
    </>
  );
}

export function AgentsPanelSlot(props: AgentsPanelSlotProps) {
  const lend = use(SlotLendContext);
  const withdraw = use(SlotWithdrawContext);
  if (lend === null || withdraw === null)
    return <SessionsHostRegion surface="agents-panel" {...props} />;
  return <LentAgentsPanelSlot {...props} lend={lend} withdraw={withdraw} />;
}

function LentAgentsPanelSlot({
  lend,
  withdraw,
  container,
  ...sessions
}: AgentsPanelSlotProps & {
  readonly lend: (slot: LentSlot) => void;
  readonly withdraw: (container: HTMLElement | null, host: AgentChatHost) => void;
}) {
  const host = useAgentChatHost();
  const shown = useShownBrain();
  const view = useAppliedWindowView();
  const brain = useBrain();
  const openDocument = useOptionalDocumentContext();
  const pageList = useOptionalPageList();
  const listedPageFilenames = use(ListedPageFilenamesContext);
  const label = usePlaceLabel();
  useLayoutEffect(() => {
    if (host === null) return;
    lend({
      host,
      pin: { shown, view, brain },
      label,
      container,
      sessions,
      bridged: { document: openDocument, pageList, listedPageFilenames },
    });
  });
  const lentContainer = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    lentContainer.current = container;
  }, [container]);
  useLayoutEffect(() => {
    if (host === null) return;
    return () => {
      withdraw(lentContainer.current, host);
    };
  }, [withdraw, host]);
  return null;
}

function knownWorkspaceName({ account, workspaceId }: CloudPlaceRef): string | null {
  const read = queryClient.getQueryData(shellQueries(account.accountId).workspaces().queryKey);
  if (read === undefined) return null;
  return shellWorkspaces(read).find((listed) => listed.workspaceId === workspaceId)?.name ?? null;
}

function usePlaceLabel(): PlaceLabel {
  const { t } = useLingui();
  const shown = useShownBrain();
  const view = useAppliedWindowView();
  const brainName = useShownBrainName();
  const { workspaceName } = useShellLocation();
  const home = shownHome(shown, view);
  const place =
    shown?.kind === 'cloud'
      ? placeOf(shown.brain)
      : shown?.kind === 'local'
        ? placeOf(shown.brain)
        : home;
  const thisComputer = place === undefined || place.host === 'device';
  return {
    brain: shown === null ? t`Home` : (brainName ?? ''),
    place: place === undefined ? '' : placeKey(place),
    workspace: thisComputer
      ? thisComputerLabel(globalThis.window?.okDesktop?.platform, t)
      : workspaceName,
  };
}
