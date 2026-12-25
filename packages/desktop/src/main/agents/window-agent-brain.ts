import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type BrainIdentity,
  type BrainRef,
  brainKey,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { AgentBrain } from '../../shared/agent-host.ts';
import type { AgentPanelHeldPlaces } from '../agent-panel-held-places.ts';
import type { SignedInAccount } from '../endpoint-client/account-read.ts';
import type { createMainPersonalSettings } from '../personal-settings.ts';
import { cloudBrainOfUrl } from '../url-scheme.ts';
import type { ShellWindowMain } from '../window-states/install.ts';
import type { ShellWindowId, ShellWindowStates } from '../window-states/window-states.ts';
import type { AgentWindowBrain } from './agent-brain.ts';
import { homeAgentWindowBrain } from './home-agent-brain.ts';

export interface ShownBrain {
  readonly brain: BrainIdentity;
  readonly workspaceId: string | null;
  readonly name: string | null;
  readonly folder: string | null;
}

export function cloudAgentWindowBrain(shown: ShownBrain): AgentWindowBrain | null {
  if (shown.brain.host !== 'cloud' || shown.workspaceId === null) return null;
  return {
    identity: { kind: 'cloud', workspaceId: shown.workspaceId, projectId: shown.brain.brainId },
    name: shown.name ?? '',
    folder: shown.folder,
    cloudOrigin: shown.brain.server,
  };
}

export function terminalAgentWindowBrain(
  shown: ShownBrain | null,
  view: WindowView | undefined,
  account: SignedInAccount,
): AgentWindowBrain | null {
  return shown === null ? homeAgentWindowBrain(view, account) : cloudAgentWindowBrain(shown);
}

export function shownAgentBrain(main: ShellWindowMain, id: ShellWindowId): ShownBrain | null {
  const shown = main.shownBrainFolder(id);
  if (shown === null) return null;
  const view = main.states.window(id)?.view;
  return {
    brain: identityOf(shown.brain),
    workspaceId: shown.brain.host === 'cloud' ? shown.brain.workspaceId : null,
    name: view?.kind === 'brain' ? view.name : null,
    folder: shown.folder,
  };
}

export function followOpenBrainTrust(
  settings: Pick<ReturnType<typeof createMainPersonalSettings>, 'subscribe'>,
  states: Pick<ShellWindowStates, 'shownBrains'>,
  refresh: (brain: BrainRef) => void,
) {
  return settings.subscribe('agents.trustedBrains', (current, previous) => {
    for (const brain of states.shownBrains()) {
      if (current.value[brain.brainId] !== previous.value[brain.brainId]) refresh(brain);
    }
  });
}

export function openCloudAgentBrain(
  main: ShellWindowMain,
  projectUrl: string,
  live: (id: ShellWindowId) => boolean,
): AgentWindowBrain | null {
  const brain = cloudBrainOfUrl(projectUrl);
  if (!brain) return null;
  let withoutFolder: AgentWindowBrain | null = null;
  for (const id of main.states.showing(brain)) {
    if (!live(id)) continue;
    const shown = shownAgentBrain(main, id);
    const resolved = shown && cloudAgentWindowBrain(shown);
    if (resolved === null) continue;
    if (resolved.folder !== null) return resolved;
    withoutFolder ??= resolved;
  }
  return withoutFolder;
}

export interface HeldAgentBrain {
  readonly resolved: AgentWindowBrain;
  readonly account: string | null;
}

type SignedInAccountOn = (brainUrl: string) => string | null;

export function heldAgentWindowBrain(
  main: Pick<ShellWindowMain, 'brainFolder'>,
  { resolved, account }: HeldAgentBrain,
  signedInAccountOn: SignedInAccountOn,
): AgentWindowBrain {
  if (resolved.identity.kind !== 'cloud' || resolved.cloudOrigin === undefined) return resolved;
  const brainUrl = cloudBrainBaseUrl(resolved.cloudOrigin, resolved.identity.projectId);
  const brain = cloudBrainOfUrl(brainUrl);
  const own = brain !== null && account !== null && account === signedInAccountOn(brainUrl);
  return { ...resolved, folder: own ? main.brainFolder(brain) : null };
}

function heldCloudAgentBrain(
  main: Pick<ShellWindowMain, 'brainFolder'>,
  places: Pick<AgentPanelHeldPlaces<HeldAgentBrain>, 'heldByAnyWindow'>,
  projectUrl: string,
  signedInAccountOn: SignedInAccountOn,
): AgentWindowBrain | null {
  const brain = cloudBrainOfUrl(projectUrl);
  if (brain === null) return null;
  const signedIn = signedInAccountOn(projectUrl);
  const held = places.heldByAnyWindow(brainKey(brain), ({ account }) => account === signedIn);
  return held === null ? null : heldAgentWindowBrain(main, held, signedInAccountOn);
}

export function currentCloudAgentBrain(
  main: ShellWindowMain,
  places: Parameters<typeof heldCloudAgentBrain>[1],
  projectUrl: string,
  live: (id: ShellWindowId) => boolean,
  signedInAccountOn: SignedInAccountOn,
): AgentWindowBrain | null {
  const open = openCloudAgentBrain(main, projectUrl, live);
  if (open !== null && open.folder !== null) return open;
  const held = heldCloudAgentBrain(main, places, projectUrl, signedInAccountOn);
  return held !== null && held.folder !== null ? held : (open ?? held);
}

export function registrationBrain(
  heldBrain: () => AgentBrain,
  openBrain: () => AgentBrain | null,
  reachedAs: 'shown' | 'held',
): () => AgentBrain | null {
  return () => openBrain() ?? (reachedAs === 'held' ? heldBrain() : null);
}
