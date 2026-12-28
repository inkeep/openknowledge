import type {
  ThreadAuthMethod,
  ThreadInfo,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { type AgentId, agentIdForAcpAgent } from '@inkeep/openknowledge-core/agent-registry';
import type { TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { t } from '@lingui/core/macro';
import { agentDisplayName } from '@/lib/acp/agent-display';

export type ThreadAuthActionKind = 'resume' | 'retry' | 'new-chat' | 'terminal-sign-in';

export type ThreadAuthOfferWithoutSignIn =
  | {
      readonly kind: ThreadAuthActionKind;
      readonly headline: string;
      readonly actionLabel: string;
      readonly guidance?: string;
      readonly terminalMethods?: readonly ThreadAuthMethod[];
    }
  | {
      readonly kind: 'none';
      readonly headline: string;
      readonly actionLabel: null;
      readonly guidance?: string;
    };

export type ThreadAuthOffer =
  | ThreadAuthOfferWithoutSignIn
  | {
      readonly kind: 'sign-in';
      readonly headline: string;
      readonly actionLabel: string;
      readonly guidance?: string;
      readonly terminalMethods: readonly ThreadAuthMethod[];
    };

export interface ThreadAuthOfferInput {
  readonly archived: boolean;
  readonly resumable: boolean;
  readonly status: ThreadStatus;
  readonly authMethods: readonly ThreadAuthMethod[];
  readonly agent: ThreadInfo['agent'];
  readonly terminalCli: TerminalCli | null | undefined;
  readonly terminalAvailable: boolean;
}

export function isThreadResumable(info: Pick<ThreadInfo, 'resumable'>): boolean {
  return info.resumable !== false;
}

function isClickable(method: ThreadAuthMethod): boolean {
  return (
    method.kind !== 'terminal' &&
    method.kind !== 'env_var' &&
    method.terminalLaunchAvailable !== true
  );
}

export function clickableAuthMethods(
  methods: readonly ThreadAuthMethod[],
): readonly ThreadAuthMethod[] {
  return methods.filter(isClickable);
}

export function manualAuthMethods(
  methods: readonly ThreadAuthMethod[],
): readonly ThreadAuthMethod[] {
  return methods.filter((method) => !isClickable(method));
}

export function terminalAuthMethods(
  methods: readonly ThreadAuthMethod[],
): readonly ThreadAuthMethod[] {
  return methods.filter((method) => method.terminalLaunchAvailable === true);
}

export function threadAuthHistoryOffer(agentName: string): ThreadAuthOfferWithoutSignIn {
  return {
    kind: 'none',
    headline: t`${agentName} needed you to sign in.`,
    actionLabel: null,
  };
}

function threadAuthNewChatOffer(agentName: string): ThreadAuthOfferWithoutSignIn {
  return {
    kind: 'new-chat',
    headline: t`${agentName} isn't running. Start a new chat to sign in.`,
    actionLabel: t`New chat with ${agentName}`,
  };
}

function terminalGuidance(terminalMethods?: readonly ThreadAuthMethod[]): { guidance?: string } {
  return terminalMethods?.[0]?.incompleteClaudeRuntime
    ? {
        guidance: t`If the terminal can't find Claude, the Claude adapter installation is incomplete.`,
      }
    : {};
}

function threadAuthTerminalOffer(
  agentName: string,
  terminalMethods?: readonly ThreadAuthMethod[],
): ThreadAuthOfferWithoutSignIn {
  return {
    kind: 'terminal-sign-in',
    headline: t`${agentName} needs you to sign in.`,
    actionLabel: t`Open terminal to sign in`,
    terminalMethods,
    ...terminalGuidance(terminalMethods),
  };
}

const SIGN_IN_COMMANDS: Partial<Record<AgentId, string>> = {
  claude: 'claude auth login',
  codex: 'codex login',
  copilot: 'copilot login',
  cursor: 'cursor-agent login',
  gemini: 'gemini',
  opencode: 'opencode auth login',
  pi: 'pi',
};

function signInGuidance(agent: ThreadInfo['agent']): string {
  const id = agent.source === 'registry' ? agentIdForAcpAgent(agent.id) : undefined;
  const command = id === undefined ? undefined : SIGN_IN_COMMANDS[id];
  const retry = t`Try again`;
  return command === undefined
    ? t`Sign in on the computer running this agent, then choose ${retry}.`
    : t`Run “${command}” in a terminal on the computer running this agent, sign in, then choose ${retry}. If the command isn't found, install it or add it to your PATH first.`;
}

function threadAuthSignedOutOffer(
  agent: ThreadInfo['agent'],
  kind: 'none' | 'retry',
  showGuidance: boolean,
): ThreadAuthOfferWithoutSignIn {
  const agentName = agentDisplayName(agent.name);
  const headline = t`${agentName} needs you to sign in.`;
  const guidance = showGuidance ? signInGuidance(agent) : undefined;
  return kind === 'none'
    ? { kind, headline, actionLabel: null, guidance }
    : { kind, headline, actionLabel: t`Try again`, guidance };
}

export function threadAuthOfferWithoutSignInMethods({
  archived,
  resumable,
  status,
  agent,
  terminalCli,
}: Omit<ThreadAuthOfferInput, 'authMethods' | 'terminalAvailable'>): ThreadAuthOfferWithoutSignIn {
  const agentName = agentDisplayName(agent.name);
  if (archived) {
    if (!resumable) {
      return threadAuthNewChatOffer(agentName);
    }
    return {
      kind: 'resume',
      headline: t`${agentName} needed you to sign in. Resume this chat to try again.`,
      actionLabel: t`Resume chat`,
    };
  }
  const history = threadAuthHistoryOffer(agentName);
  switch (status) {
    case 'auth_required':
    case 'authenticating':
      return terminalCli != null
        ? threadAuthTerminalOffer(agentName)
        : threadAuthSignedOutOffer(
            agent,
            'retry',
            status === 'auth_required' && terminalCli === null,
          );
    case 'error':
      return {
        kind: 'retry',
        headline: t`${agentName} stopped with an error.`,
        actionLabel: t`Try again`,
      };
    case 'exited':
      return threadAuthNewChatOffer(agentName);
    case 'installing':
    case 'spawning':
    case 'ready':
    case 'running':
    case 'awaiting_permission':
      return history;
    default: {
      const exhaustive: never = status;
      void exhaustive;
      return history;
    }
  }
}

export function threadAuthOffer({
  authMethods,
  agent,
  terminalCli,
  terminalAvailable,
}: Pick<
  ThreadAuthOfferInput,
  'authMethods' | 'agent' | 'terminalCli' | 'terminalAvailable'
>): ThreadAuthOffer {
  const agentName = agentDisplayName(agent.name);
  const terminalMethods = terminalAvailable ? terminalAuthMethods(authMethods) : [];
  if (clickableAuthMethods(authMethods).length > 0) {
    return {
      kind: 'sign-in',
      headline: t`Sign in to ${agentName} to continue.`,
      actionLabel: t`Sign in`,
      terminalMethods,
      ...terminalGuidance(terminalMethods),
    };
  }
  if (terminalCli != null) return threadAuthTerminalOffer(agentName);
  if (terminalCli === null && terminalMethods.length > 0)
    return threadAuthTerminalOffer(agentName, terminalMethods);
  return threadAuthSignedOutOffer(
    agent,
    authMethods.length > 0 ? 'none' : 'retry',
    terminalCli === null,
  );
}
