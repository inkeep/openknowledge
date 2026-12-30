import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { isCloudBrainRoot } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type AssembleHandoffPromptInput,
  assembleHandoffPrompt,
  type BrainReadRoute,
  type ComposeSelection,
  type CreateScenario,
  composeCreatePrompt,
  composeEmptySpacePrompt,
  composeFilePrompt,
  composeFolderPrompt,
  composeSelectionToCopy,
  composeSkillPrompt,
  composeTerminalBareLaunchPrompt,
  composeThreadBareLaunchPrompt,
  composeThreadCreatePrompt,
  type DocContext,
  type HandoffOutcome,
  type HandoffPayload,
  type HandoffScope,
  type HandoffTarget,
  type InstallState,
  OK_TERMINAL_SURFACE_PREAMBLE,
  OK_THREAD_SURFACE_PREAMBLE,
  type PromptTransport,
  promptCarriesRequest,
  promptCarriesSelection,
  TERMINAL_CLIS,
  type TerminalCli,
  withBrainName,
  withSkillPointer,
} from '@inkeep/openknowledge-core/handoff';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { t } from '@lingui/core/macro';
import { type ChatPlace, requestChatFrom } from '@/lib/acp/chat-launch';
import { type Brain, joinBrainPath } from '@/lib/brain-paths';
import { dispatchHandoff as defaultDispatchHandoff } from '@/lib/handoff/dispatch';
import { KNOWN_TARGETS } from '@/lib/handoff/targets';
import {
  recordHandoff as defaultRecordHandoff,
  type HandoffHost,
  type HandoffStatsLine,
} from '@/lib/handoff/telemetry';
import { toast } from '@/lib/toast';
import { useExternalHandoffGate } from './ExternalHandoffGate';
import { type AgentThreadLaunchDetail, requestAgentThreadLaunch } from './thread-launch-events';
import '@/lib/desktop-bridge-types';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { getBrainScope, getShownBrain } from '@/lib/brain-scope';

type ComposeContext =
  | {
      readonly scope: 'doc';
      readonly docRelativePath: string;
      readonly selection?: ComposeSelection;
      readonly instruction: string;
      readonly mentions: readonly string[];
    }
  | {
      readonly scope: 'folder';
      readonly folderRelativePath: string;
      readonly instruction: string;
      readonly mentions: readonly string[];
    }
  | {
      readonly scope: 'project';
      readonly instruction: string;
      readonly mentions: readonly string[];
    };

export interface HandoffDispatchInput {
  readonly docContext: DocContext | null;
  readonly folderRelativePath?: string;
  readonly skill?: { readonly name: string; readonly scope: SkillScope };
  readonly compose?: ComposeContext;
  readonly createDescription?: string;
  readonly createScenario?: CreateScenario;
  readonly createMentions?: readonly string[];
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
  readonly titleHint?: string;
  readonly projectDir: string;
  readonly docPath: string;
  readonly brainName?: string;
}

export function buildHandoffInput(args: {
  readonly documentPath: string | null;
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.documentPath || !args.workspace) return null;
  const relativePath = args.documentPath;
  const { contentDir, pathSeparator } = args.workspace;
  return {
    docContext: { relativePath },
    projectDir: contentDir,
    docPath: joinBrainPath(contentDir, relativePath, pathSeparator),
  };
}

export function buildBrainScopedHandoffInput(args: {
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.workspace?.contentDir) return null;
  return {
    docContext: null,
    projectDir: args.workspace.contentDir,
    docPath: '',
  };
}

export function composerBrain(workspace: Brain | null): Brain | null {
  if (workspace?.contentDir) return workspace;
  const desktop = typeof window === 'undefined' ? undefined : window.okDesktop;
  if (desktop === undefined) return null;
  if (getCloudBrain() === null && getShownBrain() !== null) return null;
  return { contentDir: '', pathSeparator: desktop.platform === 'win32' ? '\\' : '/' };
}

function cloudBrainField(workspace: Brain): { readonly brainName?: string } {
  if (workspace.contentDir !== '') return {};
  const [scope, name] =
    brainPathPrefix(getBrainScope().brainPath ?? '')
      ?.split('/')
      .slice(1) ?? [];
  return scope === undefined || name === undefined || isCloudBrainRoot(scope)
    ? {}
    : { brainName: `${scope}/${name}` };
}

interface CreateHandoffRequest {
  readonly description: string;
  readonly scenario: CreateScenario;
  readonly mentions: readonly string[];
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
  readonly titleHint?: string;
}

export function buildThreadLaunchInput(args: CreateHandoffRequest): HandoffDispatchInput {
  return {
    docContext: null,
    createDescription: args.description,
    createScenario: args.scenario,
    createMentions: args.mentions,
    ...(args.attachments !== undefined && args.attachments.length > 0
      ? { attachments: args.attachments }
      : {}),
    ...(args.attachmentDraftId === undefined ? {} : { attachmentDraftId: args.attachmentDraftId }),
    ...(args.titleHint === undefined ? {} : { titleHint: args.titleHint }),
    projectDir: '',
    docPath: '',
  };
}

export function buildCreateHandoffInput(
  args: CreateHandoffRequest & { readonly workspace: Brain | null },
): HandoffDispatchInput | null {
  const workspace = composerBrain(args.workspace);
  if (workspace === null) return null;
  return {
    ...buildThreadLaunchInput(args),
    projectDir: workspace.contentDir,
    ...cloudBrainField(workspace),
  };
}

export function buildFolderHandoffInput(args: {
  readonly folderRelativePath: string;
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.workspace?.contentDir) return null;
  if (!args.folderRelativePath) return null;
  return {
    docContext: null,
    folderRelativePath: args.folderRelativePath,
    projectDir: args.workspace.contentDir,
    docPath: '',
  };
}

export function buildSkillHandoffInput(args: {
  readonly skillName: string;
  readonly scope: SkillScope;
  readonly workspace: Brain | null;
}): HandoffDispatchInput | null {
  if (!args.workspace?.contentDir || !args.skillName) return null;
  return {
    docContext: null,
    skill: { name: args.skillName, scope: args.scope },
    projectDir: args.workspace.contentDir,
    docPath: '',
  };
}

interface ComposerRequest {
  readonly documentPath: string | null;
  readonly docRelativePath?: string;
  readonly folderRelativePath?: string;
  readonly instruction: string;
  readonly mentions: readonly string[];
  readonly selection?: ComposeSelection;
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
  readonly titleHint?: string;
}

function composerContext(args: ComposerRequest): ComposeContext {
  if (args.documentPath) {
    const relativePath = args.docRelativePath ?? args.documentPath;
    const base = {
      scope: 'doc' as const,
      docRelativePath: relativePath,
      instruction: args.instruction,
      mentions: args.mentions,
    };
    return args.selection !== undefined ? { ...base, selection: args.selection } : base;
  }
  const { instruction, mentions } = args;
  if (args.folderRelativePath) {
    return { scope: 'folder', folderRelativePath: args.folderRelativePath, instruction, mentions };
  }
  return { scope: 'project', instruction, mentions };
}

export function buildComposerThreadInput(args: ComposerRequest) {
  return {
    docContext: null,
    compose: composerContext(args),
    ...(args.attachments !== undefined && args.attachments.length > 0
      ? { attachments: args.attachments }
      : {}),
    ...(args.attachmentDraftId === undefined ? {} : { attachmentDraftId: args.attachmentDraftId }),
    ...(args.titleHint === undefined ? {} : { titleHint: args.titleHint }),
    projectDir: '',
    docPath: '',
  } satisfies HandoffDispatchInput;
}

export function buildComposerHandoffInput(
  args: ComposerRequest & { readonly workspace: Brain | null },
): HandoffDispatchInput | null {
  const workspace = composerBrain(args.workspace);
  if (workspace === null) return null;
  const input = buildComposerThreadInput(args);
  return {
    ...input,
    projectDir: workspace.contentDir,
    docPath:
      input.compose.scope === 'doc'
        ? joinBrainPath(
            workspace.contentDir,
            input.compose.docRelativePath,
            workspace.pathSeparator,
          )
        : '',
    ...cloudBrainField(workspace),
  };
}

export interface ToastAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface ToastSurface {
  success(message: string): void;
  warning(message: string, copyDetail: string): void;
  error(message: string, options?: { action?: ToastAction }): void;
}

export interface HandoffDispatchDeps {
  readonly dispatchHandoff: (payload: HandoffPayload) => Promise<HandoffOutcome>;
  readonly recordHandoff: (line: HandoffStatsLine) => Promise<void>;
  readonly toast: ToastSurface;
  readonly now: () => Date;
  readonly isElectronHost: () => boolean;
  readonly getDisplayName: (target: HandoffTarget) => string;
}

export const MAX_DISPATCH_ATTEMPTS = 3;

export function successToastMessage(displayName: string): string {
  return t`Opened in ${displayName}.`;
}

function shortenedToastMessage(displayName: string): string {
  return t`Opened in ${displayName}, but your request didn't fit in full. Copy this message to get the whole text.`;
}

export function errorToastMessage(displayName: string, attempt = 1): string {
  if (attempt >= MAX_DISPATCH_ATTEMPTS) {
    return t`Couldn't reach ${displayName} — please try again later.`;
  }
  if (attempt === MAX_DISPATCH_ATTEMPTS - 1) {
    return t`Still couldn't reach ${displayName} — try one more time?`;
  }
  return t`Couldn't reach ${displayName} — try again?`;
}

export function retryActionLabel(attempt: number): string | null {
  if (attempt >= MAX_DISPATCH_ATTEMPTS) return null;
  return attempt === MAX_DISPATCH_ATTEMPTS - 1 ? t`Try one more time` : t`Try again`;
}

function buildStatsLine(
  target: HandoffTarget,
  outcome: HandoffOutcome,
  host: HandoffHost,
  ts: string,
  scope: HandoffScope | undefined,
): HandoffStatsLine {
  const scopeField = scope === undefined ? {} : { scope };
  if (outcome.ok) {
    return { target, host, outcome: 'ok', ts, ...scopeField };
  }
  return { target, host, outcome: 'error', ts, reason: outcome.reason, ...scopeField };
}

function composeContextToAssembleInput(
  compose: ComposeContext,
  target: HandoffTarget,
  transport: PromptTransport,
  route: BrainReadRoute | undefined,
): AssembleHandoffPromptInput {
  if (compose.scope === 'doc') {
    const base = {
      scope: 'doc' as const,
      docRelativePath: compose.docRelativePath,
      instruction: compose.instruction,
      mentions: compose.mentions,
      target,
      transport,
      ...(route === undefined ? {} : { route }),
    };
    return compose.selection !== undefined ? { ...base, selection: compose.selection } : base;
  }
  if (compose.scope === 'folder') {
    return {
      scope: 'folder',
      folderRelativePath: compose.folderRelativePath,
      instruction: compose.instruction,
      mentions: compose.mentions,
      target,
      transport,
    };
  }
  return {
    scope: 'project',
    instruction: compose.instruction,
    mentions: compose.mentions,
    target,
    transport,
  };
}

export function selectScopedPrompt(
  input: HandoffDispatchInput,
  target: HandoffTarget,
  transport: PromptTransport,
  route?: BrainReadRoute,
): string {
  if (input.compose) {
    return assembleHandoffPrompt(
      composeContextToAssembleInput(input.compose, target, transport, route),
    );
  }
  if (input.skill) {
    return composeSkillPrompt(input.skill.name, input.skill.scope, route);
  }
  const directive =
    input.docContext !== null
      ? composeFilePrompt(input.docContext.relativePath, undefined, transport)
      : input.folderRelativePath
        ? composeFolderPrompt(input.folderRelativePath, undefined, transport)
        : input.createDescription !== undefined
          ? composeCreatePrompt(
              input.createDescription,
              input.createScenario ?? 'new-project',
              input.createMentions ?? [],
              target,
              transport,
            )
          : composeEmptySpacePrompt(undefined, transport);
  return withSkillPointer(directive, route);
}

export function composeTerminalLaunchPrompt(
  input: HandoffDispatchInput,
  cli: TerminalCli,
  route?: BrainReadRoute,
): string {
  if (input.createScenario === 'home' && input.createDescription !== undefined)
    return composeCreatePrompt(
      input.createDescription,
      input.createScenario,
      input.createMentions ?? [],
      TERMINAL_CLIS[cli].handoffTarget,
      'terminal',
    );
  if (
    input.compose !== undefined ||
    input.createDescription !== undefined ||
    input.skill !== undefined
  ) {
    return `${OK_TERMINAL_SURFACE_PREAMBLE} ${selectScopedPrompt(input, TERMINAL_CLIS[cli].handoffTarget, 'terminal', route)}`;
  }
  return composeTerminalBareLaunchPrompt(input.docContext?.relativePath ?? null, route);
}

function composeThreadLaunchPrompt(input: HandoffDispatchInput): string {
  if (input.createDescription !== undefined)
    return composeThreadCreatePrompt(input.createDescription, input.createMentions ?? []);
  if (input.compose !== undefined || input.skill !== undefined) {
    return `${OK_THREAD_SURFACE_PREAMBLE} ${selectScopedPrompt(input, 'claude-code', 'chat')}`;
  }
  return composeThreadBareLaunchPrompt(input.docContext?.relativePath ?? null);
}

function documentPathFromInput(input: HandoffDispatchInput): string | null {
  const rel =
    input.compose?.scope === 'doc' ? input.compose.docRelativePath : input.docContext?.relativePath;
  return typeof rel !== 'string' || rel === '' ? null : rel;
}

function typedRequest(input: HandoffDispatchInput): string {
  return input.compose?.instruction ?? input.createDescription ?? '';
}

function textThatDidNotFit(input: HandoffDispatchInput, prompt: string): string | null {
  const request = typedRequest(input);
  const { compose } = input;
  if (
    compose?.scope === 'doc' &&
    compose.selection !== undefined &&
    !promptCarriesSelection(prompt)
  ) {
    const selection = composeSelectionToCopy(compose.selection, compose.docRelativePath);
    return `${request}\n\n${selection}`.trimStart();
  }
  return promptCarriesRequest(prompt, request) ? null : request;
}

export function sayIfTerminalPromptWasCut(
  input: HandoffDispatchInput,
  cli: TerminalCli,
  prompt: string,
): void {
  const missed = textThatDidNotFit(input, prompt);
  if (missed === null) return;
  const { displayName } = TERMINAL_CLIS[cli];
  defaultHandoffDispatchDeps().toast.warning(shortenedToastMessage(displayName), missed);
}

export function threadTitleHintFromInput(input: HandoffDispatchInput): string | null {
  const hint = input.titleHint;
  if (hint !== undefined && hint.trim() !== '') return hint;
  const typed = typedRequest(input);
  return typed.trim() === '' ? null : typed;
}

export function startAgentThreadForInput(
  input: HandoffDispatchInput,
  opts?: {
    agent?: { source: 'registry' | 'custom'; id: string };
    filesLost?: AgentThreadLaunchDetail['filesLost'];
    parking?: AgentThreadLaunchDetail['parking'];
    onSettled?: (started: boolean | 'forwarded', message?: string) => void;
    clickedAt?: number;
    entryPoint?: AgentThreadLaunchDetail['entryPoint'];
    sentFrom?: ChatPlace;
  },
): void {
  const detail: AgentThreadLaunchDetail = {
    agent: opts?.agent ?? null,
    prompt: composeThreadLaunchPrompt(input),
    documentPath: documentPathFromInput(input),
    titleHint: threadTitleHintFromInput(input),
    attachments: input.attachments ?? null,
    ...(opts?.filesLost === undefined ? {} : { filesLost: opts.filesLost }),
    ...(opts?.parking === undefined ? {} : { parking: opts.parking }),
    ...(opts?.onSettled === undefined ? {} : { onSettled: opts.onSettled }),
    ...(opts?.clickedAt === undefined ? {} : { clickedAt: opts.clickedAt }),
    ...(opts?.entryPoint === undefined ? {} : { entryPoint: opts.entryPoint }),
    ...(input.attachmentDraftId === undefined
      ? {}
      : { attachmentDraftId: input.attachmentDraftId }),
  };
  if (opts?.sentFrom === undefined) requestAgentThreadLaunch(detail);
  else requestChatFrom(opts.sentFrom, detail);
}

export async function runHandoffDispatch(
  target: HandoffTarget,
  input: HandoffDispatchInput,
  deps: HandoffDispatchDeps,
  attempt = 1,
  retryDispatch?: (nextAttempt: number) => Promise<HandoffOutcome>,
  failureShownBy: 'toast' | 'caller' = 'toast',
): Promise<HandoffOutcome> {
  const scoped = selectScopedPrompt(input, target, { linkFolder: input.projectDir });
  const payload: HandoffPayload = {
    target,
    projectDir: input.projectDir,
    docPath: input.docPath,
    prompt: input.brainName === undefined ? scoped : withBrainName(input.brainName, scoped),
  };

  const outcome = await deps.dispatchHandoff(payload);

  const host: HandoffHost = deps.isElectronHost() ? 'electron' : 'web';
  const ts = deps.now().toISOString();
  const compose = input.compose;
  const shipsSelection = compose?.scope === 'doc' && compose.selection !== undefined;
  const line = buildStatsLine(target, outcome, host, ts, shipsSelection ? 'selection' : undefined);
  await deps.recordHandoff(line);

  const displayName = deps.getDisplayName(target);
  if (outcome.ok) {
    const missed = textThatDidNotFit(input, payload.prompt);
    if (missed === null) {
      deps.toast.success(successToastMessage(displayName));
    } else {
      deps.toast.warning(shortenedToastMessage(displayName), missed);
    }
  } else if (failureShownBy === 'toast') {
    const label = retryActionLabel(attempt);
    const message = errorToastMessage(displayName, attempt);
    if (label !== null) {
      deps.toast.error(message, {
        action: {
          label,
          onClick: () => {
            void (
              retryDispatch?.(attempt + 1) ?? runHandoffDispatch(target, input, deps, attempt + 1)
            ).then((retryOutcome) => {
              if (!retryOutcome.ok && retryOutcome.reason === 'superseded') {
                deps.toast.error(t`A newer handoff replaced this retry.`);
              }
            });
          },
        },
      });
    } else {
      deps.toast.error(message);
    }
  }

  return outcome;
}

export function getDisplayNameDefault(target: HandoffTarget): string {
  const entry = KNOWN_TARGETS.find((t) => t.id === target);
  return entry?.displayName ?? target;
}

export function isElectronHostDefault(
  windowLike: { okDesktop?: unknown } | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
): boolean {
  return windowLike?.okDesktop != null;
}

export function defaultHandoffDispatchDeps(): HandoffDispatchDeps {
  return {
    dispatchHandoff: defaultDispatchHandoff,
    recordHandoff: defaultRecordHandoff,
    toast: {
      success: (message: string) => {
        toast.show({ title: message, tone: 'success' });
      },
      warning: (message: string, copyDetail: string) => {
        toast.show({
          title: message,
          copyDetail,
          tone: 'warning',
          lifetime: { kind: 'until-closed' },
        });
      },
      error: (message: string, options?: { action?: ToastAction }) => {
        const action = options?.action;
        toast.show({
          title: message,
          tone: 'error',
          actions: action && {
            main: { kind: 'retry', label: action.label, onSelect: action.onClick },
          },
        });
      },
    },
    now: () => new Date(),
    isElectronHost: () => isElectronHostDefault(),
    getDisplayName: getDisplayNameDefault,
  };
}

interface UseHandoffDispatchResult {
  dispatch: (
    target: HandoffTarget,
    input: HandoffDispatchInput,
    options: HandoffDispatchOptions,
  ) => Promise<HandoffOutcome>;
}

export interface HandoffDispatchOptions {
  readonly installState: InstallState;
  readonly checkInstalled?: (() => Promise<Record<HandoffTarget, InstallState> | null>) | undefined;
  readonly restoreFocus?: () => void;
  readonly onDownloadOffered?: () => void;
  readonly failureShownBy?: 'toast' | 'caller';
  readonly draft?: { readonly retry: () => boolean; readonly failed: () => void };
  readonly onRetryOpened?: () => void;
}

export function useHandoffDispatch(): UseHandoffDispatchResult {
  const gate = useExternalHandoffGate();
  const dispatchAttempt = (
    target: HandoffTarget,
    input: HandoffDispatchInput,
    attempt: number,
    options: HandoffDispatchOptions,
  ): Promise<HandoffOutcome> =>
    gate.dispatch(
      target,
      () =>
        runHandoffDispatch(
          target,
          input,
          defaultHandoffDispatchDeps(),
          attempt,
          async (nextAttempt) => {
            if (options.draft?.retry() === false) return { ok: false, reason: 'superseded' };
            return dispatchAttempt(target, input, nextAttempt, {
              ...options,
              checkInstalled: undefined,
            })
              .then((outcome) => {
                if (outcome.ok) options.onRetryOpened?.();
                return outcome;
              })
              .finally(options.draft?.failed);
          },
          options.failureShownBy,
        ),
      { ...options, projectDir: input.projectDir },
    );
  return {
    dispatch: (target, input, options) => dispatchAttempt(target, input, 1, options),
  };
}
