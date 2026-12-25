import {
  type AgentId,
  type ApplyReport,
  agentIdForHandoffTarget,
  type ConnectionCell,
  KNOWN_HANDOFF_TARGETS,
  statePolicyFor,
} from '@inkeep/openknowledge-core/agent-registry';
import type { HandoffOutcome, HandoffTarget } from '@inkeep/openknowledge-core/handoff';
import { can } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { createContext, type ReactNode, use, useEffect, useRef, useState } from 'react';
import {
  type AgentConnection,
  type ApplyConnections,
  CONNECTION_PARTS,
  connectionsFromSnapshot,
  intentsForParts,
} from '@/components/settings/AgentConnectionDialogs';
import {
  cliRouteReachable,
  deriveRowConnectionStatus,
} from '@/components/settings/agent-connection-status';
import { connectionsAccessOf } from '@/components/settings/agent-connections-read-state';
import {
  type ApplyAgentConnectionsResult,
  applyAgentConnectionIntents,
} from '@/lib/agent-connections';
import { deepActiveElement } from '@/lib/focus-return';
import { openExternal } from '@/lib/handoff/open-external';
import { recordHandoff } from '@/lib/handoff/telemetry';
import { dontAskAgainOnThisComputerLabel } from '@/lib/platform-labels';
import { toast } from '@/lib/toast';
import { useSetting } from '@/settings/root/use-setting';
import { ConnectToolDialog } from '@/settings/sections/ConnectToolDialog';
import type { HandoffDispatchOptions } from './useHandoffDispatch';

type RawHandoffDispatch = () => Promise<HandoffOutcome>;

interface PendingHandoff {
  readonly id: number;
  readonly target: HandoffTarget;
  readonly rawDispatch: RawHandoffDispatch;
  readonly returnFocus: HTMLElement | null;
  readonly restoreFocus: (() => void) | undefined;
  readonly resolve: (outcome: HandoffOutcome) => void;
  readonly reject: (reason?: unknown) => void;
  readonly check: {
    readonly controller: AbortController;
    statusTimer: ReturnType<typeof setTimeout> | null;
    deadlineTimer: ReturnType<typeof setTimeout> | null;
  };
}

type GateState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'checking';
      readonly id: number;
      readonly target: HandoffTarget;
      readonly visible: boolean;
    }
  | {
      readonly kind: 'setup';
      readonly pending: PendingHandoff;
      readonly connection: AgentConnection;
      readonly cliReachable: boolean;
    };

interface ExternalHandoffGateDispatchOptions extends HandoffDispatchOptions {
  readonly projectDir: string;
}

interface ExternalHandoffGateValue {
  dispatch: (
    target: HandoffTarget,
    rawDispatch: RawHandoffDispatch,
    options: ExternalHandoffGateDispatchOptions,
  ) => Promise<HandoffOutcome>;
}

const ExternalHandoffGateContext = createContext<ExternalHandoffGateValue | null>(null);
const CHECK_STATUS_DELAY_MS = 250;
const CHECK_DEADLINE_MS = 10_000;

type ExternalReadiness =
  | { readonly kind: 'ready' }
  | {
      readonly kind: 'setup';
      readonly connection: AgentConnection;
      readonly cliReachable: boolean;
    }
  | {
      readonly kind: 'unknown';
      readonly cause:
        | 'unavailable'
        | 'read-failed'
        | 'missing-snapshot'
        | 'unknown-status'
        | 'missing-row';
      readonly detail?: string;
    };

type ReadinessBypassCause =
  | 'unmapped-target'
  | 'read-threw'
  | 'read-timeout'
  | 'check-threw'
  | 'derivation-threw'
  | Extract<ExternalReadiness, { readonly kind: 'unknown' }>['cause'];

function diagnosticDetail(value: unknown): string | undefined {
  const raw = value instanceof Error ? value.message : typeof value === 'string' ? value : null;
  const normalized = raw?.replace(/\s+/g, ' ').trim().slice(0, 240);
  return normalized || undefined;
}

function warnReadinessBypass(
  target: HandoffTarget,
  cause: ReadinessBypassCause,
  rawDetail?: unknown,
): void {
  const detail = diagnosticDetail(rawDetail);
  console.warn('[handoff] external readiness check bypassed', {
    target,
    cause,
    ...(detail === undefined ? {} : { detail }),
  });
}

function stopCheck(pending: PendingHandoff): void {
  const { check } = pending;
  if (check.statusTimer !== null) clearTimeout(check.statusTimer);
  if (check.deadlineTimer !== null) clearTimeout(check.deadlineTimer);
  check.statusTimer = null;
  check.deadlineTimer = null;
  check.controller.abort();
}

function settleWithoutDispatch(
  pending: PendingHandoff,
  reason: 'not-installed' | 'setup-canceled' | 'superseded',
): void {
  recordWithoutDispatch(pending.target, reason);
  pending.resolve({ ok: false, reason });
}

function recordWithoutDispatch(
  target: HandoffTarget,
  reason: 'not-installed' | 'setup-canceled' | 'superseded',
): void {
  void recordHandoff({
    target,
    host: typeof window !== 'undefined' && window.okDesktop != null ? 'electron' : 'web',
    outcome: 'error',
    reason,
    ts: new Date().toISOString(),
  });
}

function externalReadiness(
  agentId: AgentId,
  result: ApplyAgentConnectionsResult,
): ExternalReadiness {
  if (connectionsAccessOf(result) !== 'manage')
    return { kind: 'unknown', cause: 'unavailable', detail: result.error };
  if (!result.ok) return { kind: 'unknown', cause: 'read-failed', detail: result.error };
  const { snapshot } = result;
  if (snapshot === null) return { kind: 'unknown', cause: 'missing-snapshot' };
  const status = deriveRowConnectionStatus({
    agentId,
    mode: 'external',
    snapshot,
    detected: true,
  });
  if (status === 'connected') return { kind: 'ready' };
  if (status !== 'not-connected')
    return { kind: 'unknown', cause: 'unknown-status', detail: status };

  const connection = connectionsFromSnapshot(snapshot, {
    forceDetected: [agentId],
  }).find((entry) => entry.id === agentId);
  return connection === undefined
    ? { kind: 'unknown', cause: 'missing-row' }
    : { kind: 'setup', connection, cliReachable: cliRouteReachable(agentId, snapshot) };
}

function peerCopyRemoved(step: ApplyReport['actions'][number], report: ApplyReport): boolean {
  return report.actions.some(
    (peer) =>
      peer.satisfierId !== step.satisfierId &&
      peer.piece === step.piece &&
      peer.desired === 'absent' &&
      peer.action === 'removed',
  );
}

function settledState(step: ApplyReport['actions'][number] | undefined, report: ApplyReport) {
  switch (step?.action) {
    case 'written':
    case 'overwritten':
      return 'satisfied';
    case 'removed':
      return 'absent';
    case 'no_op':
      if (step.desired === 'present') return 'satisfied';
      return peerCopyRemoved(step, report) ? 'absent' : null;
    case 'unchanged':
      return step.desired === 'present' ? 'satisfied' : null;
    default:
      return null;
  }
}

function settledCell(cell: ConnectionCell, report: ApplyReport): ConnectionCell {
  const state = settledState(
    report.actions.find((step) => step.satisfierId === cell.satisfierId),
    report,
  );
  if (state === null) return cell;
  const policy = statePolicyFor(state);
  return { ...cell, state, checked: policy.counts, exception: policy.exception };
}

function keepProbedCells(
  previous: AgentConnection,
  next: AgentConnection,
  report: ApplyReport,
): AgentConnection {
  const cells = { ...next.cells };
  for (const part of CONNECTION_PARTS) {
    const before = previous.cells[part];
    if (
      before !== undefined &&
      before.state !== 'unprobed' &&
      (cells[part]?.state ?? 'unprobed') === 'unprobed'
    ) {
      cells[part] = settledCell(before, report);
    }
  }
  return { ...next, cells };
}

export function ExternalHandoffGateProvider({
  children,
  applyConnections = applyAgentConnectionIntents,
}: {
  children: ReactNode;
  applyConnections?: ApplyConnections;
}) {
  const { t } = useLingui();
  const skipSetupPrompt = useSetting('agents.skipSetupPrompt', {
    setting: t`Setup prompts`,
    completionNotice: 'feature',
  });
  const savedSkip = skipSetupPrompt.answeredEntry;
  const offersSkip = savedSkip === undefined || can(savedSkip.capabilities, 'change');
  const notSaved = () =>
    toast.show({ title: t`Your change was not saved. Try again in a moment.`, tone: 'error' });
  const [state, setState] = useState<GateState>({ kind: 'idle' });
  const [rememberSkip, setRememberSkip] = useState(false);
  const activeRef = useRef<PendingHandoff | null>(null);
  const requestVersion = useRef(0);

  function isActive(pending: PendingHandoff): boolean {
    return activeRef.current?.id === pending.id;
  }

  function detach(pending: PendingHandoff): boolean {
    if (!isActive(pending)) return false;
    activeRef.current = null;
    stopCheck(pending);
    setState({ kind: 'idle' });
    return true;
  }

  useEffect(
    () => () => {
      const pending = activeRef.current;
      if (pending === null) return;
      activeRef.current = null;
      stopCheck(pending);
      settleWithoutDispatch(pending, 'superseded');
    },
    [],
  );

  function cancel(pending: PendingHandoff): void {
    if (!detach(pending)) return;
    settleWithoutDispatch(pending, 'setup-canceled');
  }

  function runReady(pending: PendingHandoff): void {
    if (!detach(pending)) return;
    void Promise.resolve().then(pending.rawDispatch).then(pending.resolve, pending.reject);
  }

  function refreshReturnFocus(pending: PendingHandoff): PendingHandoff {
    const activeElement = deepActiveElement();
    if (activeElement === null || activeElement === document.body || !activeElement.isConnected) {
      return pending;
    }
    const refreshed = { ...pending, returnFocus: activeElement };
    activeRef.current = refreshed;
    return refreshed;
  }

  async function check(pending: PendingHandoff): Promise<void> {
    const agentId = agentIdForHandoffTarget(pending.target);
    if (agentId === undefined) {
      warnReadinessBypass(pending.target, 'unmapped-target');
      runReady(pending);
      return;
    }

    let result: ApplyAgentConnectionsResult;
    try {
      result = await applyConnections([], { webSignal: pending.check.controller.signal });
    } catch (error) {
      if (!isActive(pending)) return;
      warnReadinessBypass(pending.target, 'read-threw', error);
      runReady(pending);
      return;
    }
    if (!isActive(pending)) return;
    let readiness: ExternalReadiness;
    try {
      readiness = externalReadiness(agentId, result);
    } catch (error) {
      warnReadinessBypass(pending.target, 'derivation-threw', error);
      runReady(pending);
      return;
    }
    if (readiness.kind !== 'setup') {
      if (readiness.kind === 'unknown') {
        warnReadinessBypass(pending.target, readiness.cause, readiness.detail);
      }
      runReady(pending);
      return;
    }
    stopCheck(pending);
    setRememberSkip(false);
    setState({
      kind: 'setup',
      pending: refreshReturnFocus(pending),
      connection: readiness.connection,
      cliReachable: readiness.cliReachable,
    });
  }

  function offerDownload(id: HandoffTarget): void {
    const target = KNOWN_HANDOFF_TARGETS.find((candidate) => candidate.id === id);
    if (target === undefined) return;
    void openExternal(target.installUrl);
    toast.show({
      title: t`${target.displayName} isn't installed yet — opening its download page.`,
      tone: 'info',
    });
  }

  function startCheck(pending: PendingHandoff): void {
    const { target } = pending;
    if (skipSetupPrompt.value.includes(target)) {
      runReady(pending);
      return;
    }
    pending.check.deadlineTimer = setTimeout(() => {
      if (!isActive(pending)) return;
      warnReadinessBypass(target, 'read-timeout');
      runReady(pending);
    }, CHECK_DEADLINE_MS);
    void check(pending).catch((error) => {
      if (!isActive(pending)) return;
      warnReadinessBypass(target, 'check-threw', error);
      runReady(pending);
    });
  }

  function dispatch(
    target: HandoffTarget,
    rawDispatch: RawHandoffDispatch,
    options: ExternalHandoffGateDispatchOptions,
  ): Promise<HandoffOutcome> {
    const superseded = activeRef.current;
    if (superseded !== null && detach(superseded)) {
      settleWithoutDispatch(superseded, 'superseded');
    }

    const id = ++requestVersion.current;
    if (options.installState.installed === false) {
      recordWithoutDispatch(target, 'not-installed');
      offerDownload(target);
      return Promise.resolve({ ok: false, reason: 'not-installed' });
    }
    return new Promise<HandoffOutcome>((resolve, reject) => {
      const activeElement = deepActiveElement();
      const pending: PendingHandoff = {
        id,
        target,
        rawDispatch,
        returnFocus: activeElement?.tagName === 'BODY' ? null : activeElement,
        restoreFocus: options.restoreFocus,
        resolve,
        reject,
        check: {
          controller: new AbortController(),
          statusTimer: null,
          deadlineTimer: null,
        },
      };
      activeRef.current = pending;
      setState({ kind: 'checking', id, target, visible: false });
      pending.check.statusTimer = setTimeout(() => {
        if (!isActive(pending)) return;
        setState((current) =>
          current.kind === 'checking' && current.id === id
            ? { ...current, visible: true }
            : current,
        );
      }, CHECK_STATUS_DELAY_MS);
      if (options.installState.installed !== null || options.checkInstalled === undefined) {
        startCheck(pending);
        return;
      }
      void options.checkInstalled().then((states) => {
        if (!isActive(pending)) return;
        if (states?.[target].installed === true) {
          startCheck(pending);
          return;
        }
        detach(pending);
        settleWithoutDispatch(pending, states === null ? 'superseded' : 'not-installed');
        if (states !== null) offerDownload(target);
      });
    });
  }

  const setupState = state.kind === 'setup' ? state : null;
  const handoffLabel = setupState?.connection.label ?? '';
  const platform = globalThis.window?.okDesktop?.platform;
  const checkingLabel =
    state.kind === 'checking'
      ? (KNOWN_HANDOFF_TARGETS.find((target) => target.id === state.target)?.displayName ??
        state.target)
      : '';

  return (
    <ExternalHandoffGateContext value={{ dispatch }}>
      {children}
      {state.kind === 'checking' && state.visible ? (
        <div
          role="status"
          aria-live="polite"
          data-read-state="checking"
          className="pointer-events-none fixed left-1/2 top-4 z-50 -translate-x-1/2 rounded-full border border-border bg-background px-4 py-2 text-sm text-foreground shadow-md"
        >
          {t`Checking connection to ${checkingLabel}…`}
        </div>
      ) : null}
      {setupState !== null ? (
        <ConnectToolDialog
          key={setupState.pending.id}
          connection={setupState.connection}
          open
          onOpenChange={(open) => {
            if (!open) cancel(setupState.pending);
          }}
          finalFocus={() => {
            const returnFocus = setupState.pending.returnFocus;
            if (returnFocus?.isConnected === true) return returnFocus;
            if (setupState.pending.restoreFocus === undefined) return true;
            setupState.pending.restoreFocus();
            return false;
          }}
          validateSave={(parts) => {
            if (parts.projectMcp || parts.globalMcp) return null;
            if (!setupState.cliReachable) return t`To save this setup, turn on Global MCP server.`;
            if (parts.discoverySkill) return null;
            return t`To save this setup, turn on Skill or Global MCP server.`;
          }}
          alternateAction={{
            label: t`Open ${handoffLabel}`,
            onClick: () => {
              if (rememberSkip && offersSkip) {
                const saving = skipSetupPrompt.set(
                  (saved) => [...new Set([...saved, setupState.pending.target])],
                  {
                    onFailed: (error) => {
                      if (error.failure.kind !== 'superseded') notSaved();
                    },
                  },
                );
                if (!saving) notSaved();
              }
              runReady(setupState.pending);
            },
            preference: offersSkip
              ? {
                  checked: rememberSkip,
                  label: dontAskAgainOnThisComputerLabel(platform, handoffLabel),
                  onCheckedChange: setRememberSkip,
                }
              : undefined,
          }}
          onSave={async (parts, alsoRemove) => {
            const result = await applyConnections(
              intentsForParts(setupState.connection, parts, alsoRemove),
            );
            if (!isActive(setupState.pending)) return result;
            if (!result.ok) return result;
            let readiness: ExternalReadiness;
            try {
              readiness = externalReadiness(setupState.connection.id, result);
            } catch (error) {
              warnReadinessBypass(setupState.pending.target, 'derivation-threw', error);
              return {
                kind: 'saved-not-ready',
                message: t`Changes were saved, but OpenKnowledge could not confirm a connection to ${handoffLabel}. Check the MCP server settings for this app, then select Save and open to check again.`,
              };
            }
            if (readiness.kind === 'setup') {
              const saved = setupState.pending;
              setState((current) =>
                current.kind === 'setup' && current.pending.id === saved.id
                  ? {
                      ...current,
                      connection: keepProbedCells(
                        current.connection,
                        readiness.connection,
                        result.report,
                      ),
                    }
                  : current,
              );
            }
            if (readiness.kind !== 'ready') {
              return {
                kind: 'saved-not-ready',
                message: t`Changes were saved, but OpenKnowledge could not confirm a connection to ${handoffLabel}. Check the MCP server settings for this app, then select Save and open to check again.`,
              };
            }
            runReady(setupState.pending);
            return result;
          }}
        />
      ) : null}
    </ExternalHandoffGateContext>
  );
}

export function useExternalHandoffGate(): ExternalHandoffGateValue {
  const value = use(ExternalHandoffGateContext);
  if (value === null) {
    throw new Error('useExternalHandoffGate must be used within <ExternalHandoffGateProvider />');
  }
  return value;
}
