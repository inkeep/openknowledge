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
  for (const id of main.states.showing(brain)) {
    if (!live(id)) continue;
    const shown = shownAgentBrain(main, id);
    const resolved = shown && cloudAgentWindowBrain(shown);
    if (resolved) return resolved;
  }
  return null;
}

export function heldAgentWindowBrain(
  main: Pick<ShellWindowMain, 'brainFolder'>,
  held: AgentWindowBrain,
): AgentWindowBrain {
  if (held.identity.kind !== 'cloud' || held.cloudOrigin === undefined) return held;
  const brain = cloudBrainOfUrl(cloudBrainBaseUrl(held.cloudOrigin, held.identity.projectId));
  return brain === null ? held : { ...held, folder: main.brainFolder(brain) };
}

function heldCloudAgentBrain(
  main: Pick<ShellWindowMain, 'brainFolder'>,
  places: Pick<AgentPanelHeldPlaces<{ readonly resolved: AgentWindowBrain }>, 'heldByAnyWindow'>,
  projectUrl: string,
): AgentWindowBrain | null {
  const brain = cloudBrainOfUrl(projectUrl);
  const held = brain === null ? null : places.heldByAnyWindow(brainKey(brain));
  return held === null ? null : heldAgentWindowBrain(main, held.resolved);
}

export function currentCloudAgentBrain(
  main: ShellWindowMain,
  places: Parameters<typeof heldCloudAgentBrain>[1],
  projectUrl: string,
  live: (id: ShellWindowId) => boolean,
): AgentWindowBrain | null {
  return (
    openCloudAgentBrain(main, projectUrl, live) ?? heldCloudAgentBrain(main, places, projectUrl)
  );
}

export function registrationBrain(
  heldBrain: () => AgentBrain,
  openBrain: () => AgentBrain | null,
  reachedAs: 'shown' | 'held',
): () => AgentBrain | null {
  return () => openBrain() ?? (reachedAs === 'held' ? heldBrain() : null);
}
