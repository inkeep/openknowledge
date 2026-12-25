import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useRef } from 'react';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import {
  startAgentThreadForInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import {
  enabledDesktopTargets,
  enabledTerminalClis,
  enabledThreadAgents,
  resolveLauncherSelection,
  unresolvedDesktopTargets,
} from '@/lib/acp/launcher-selection';
import {
  pickEffectiveDefaultAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import type { Brain } from '@/lib/brain-paths';
import { getBrainScopeSignal, getShownBrain, shownOnThisComputer } from '@/lib/brain-scope';
import { copyFullPathWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import {
  buildSendToAiInputForActiveTarget,
  resolveActiveTargetAbsPath,
  resolveActiveTargetRelativePath,
  resolveActiveTargetSyncedItem,
} from '@/lib/file-menu-target-resolvers';
import { readShownLocalBrainFolder } from '@/lib/local-brain-folder';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { useStickyAgent } from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';

const FILE_TARGET_MENU_ACTIONS = [
  'reveal-in-finder',
  'send-to-ai',
  'copy-full-path',
  'copy-relative-path',
] as const;

type FileTargetMenuAction = (typeof FILE_TARGET_MENU_ACTIONS)[number];

function assertNeverFileTargetMenuAction(action: never): never {
  throw new Error(`Unhandled file menu action: ${String(action)}`);
}

export function FileTargetMenuActionHandler() {
  const { t } = useLingui();
  const { activeTarget } = useDocumentContext();
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const workspace = useBrain();
  const offersSyncedReveal = useSyncedFolderActive() && workspace === null;
  const singleFile = useSingleFileMode();
  const { states: handoffInstallStates, refresh: refreshInstalledAgents } = useInstalledAgents();
  const { dispatch: dispatchHandoff } = useHandoffDispatch();
  const terminalLaunch = useTerminalLaunch();
  const enabledOverrides = useEnabledOverrides();
  const registeredAgents = useRegisteredAgents();
  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const stickyAgentId = useStickyAgent();

  const lookups = useRef(
    new Map<string, { readonly brain: AbortSignal; act: (folder: Brain) => void }>(),
  );

  const inBrainFolder = async (failed: string, act: (folder: Brain) => void) => {
    if (workspace !== null) return act(workspace);
    if (!shownOnThisComputer(getShownBrain())) return;
    const brain = getBrainScopeSignal();
    const underWay = lookups.current.get(failed);
    if (underWay?.brain === brain) {
      underWay.act = act;
      return;
    }
    const chosen = { brain, act };
    lookups.current.set(failed, chosen);
    const folder = await readShownLocalBrainFolder().catch(
      (error: unknown) => void console.warn('[file-menu] reading the brain folder failed:', error),
    );
    if (brain.aborted) return;
    lookups.current.delete(failed);
    if (folder) chosen.act(folder);
    else toast.show({ title: failed, tone: 'error' });
  };

  const handle = useEffectEvent((action: FileTargetMenuAction) => {
    switch (action) {
      case 'reveal-in-finder': {
        if (!bridge) return;
        if (offersSyncedReveal) {
          void revealSyncedItem(resolveActiveTargetSyncedItem(activeTarget));
          return;
        }
        void inBrainFolder(t`Couldn't show this in its folder. Try again.`, (folder) => {
          void bridge.shell.showItemInFolder(resolveActiveTargetAbsPath(activeTarget, folder));
        });
        return;
      }
      case 'send-to-ai': {
        const inAppAgents = enabledThreadAgents(registeredAgents, enabledOverrides);
        const selection = resolveLauncherSelection({
          sticky: stickyAgentId,
          effectiveThreadAgent: pickEffectiveDefaultAgent(inAppAgents, defaultRegisteredAgent),
          enabledClis:
            terminalLaunch !== null
              ? enabledTerminalClis(enabledOverrides, terminalLaunch.installedClis)
              : [],
          enabledDesktopTargets: enabledDesktopTargets(enabledOverrides, handoffInstallStates),
          unresolvedDesktopTargets: unresolvedDesktopTargets(
            enabledOverrides,
            handoffInstallStates,
          ),
          installedClis: terminalLaunch?.installedClis ?? {},
          terminalAvailable: terminalLaunch !== null,
          threadsAvailable: !singleFile,
          desktopSelectable: true,
        });
        if (selection.kind === 'none') {
          toast.show({
            title:
              singleFile && inAppAgents.length > 0
                ? t`Agents in the app don’t work with a single file`
                : t`No AI agents installed`,
            tone: 'error',
          });
          return;
        }
        void inBrainFolder(t`Couldn't open this with AI. Try again.`, (folder) => {
          const input = buildSendToAiInputForActiveTarget(activeTarget, folder);
          if (!input) return;
          if (selection.kind === 'thread') {
            startAgentThreadForInput(input, {
              agent: { source: selection.agent.source, id: selection.agent.id },
            });
            return;
          }
          if (selection.kind === 'cli') {
            terminalLaunch?.launchInTerminal(input, selection.cli);
            return;
          }
          if (selection.kind === 'terminal') return;
          void dispatchHandoff(selection.target, input, {
            installState: handoffInstallStates[selection.target],
            checkInstalled: refreshInstalledAgents,
          });
        });
        return;
      }
      case 'copy-full-path': {
        void inBrainFolder(t`Couldn't copy the full path`, (folder) => {
          copyFullPathWithToast(resolveActiveTargetAbsPath(activeTarget, folder));
        });
        return;
      }
      case 'copy-relative-path': {
        const relPath = resolveActiveTargetRelativePath(activeTarget);
        if (relPath === '') {
          toast.show({ title: t`No file or folder selected`, tone: 'error' });
          return;
        }
        copyRelativePathWithToast(relPath);
        return;
      }
      default:
        assertNeverFileTargetMenuAction(action);
    }
  });

  useEffect(
    () => subscribeLocalMenuAction(FILE_TARGET_MENU_ACTIONS, (action) => handle(action)),
    [],
  );

  return null;
}
