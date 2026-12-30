import type {
  OkDesktopBridge,
  OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { LoneFileSession, WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { QueryClientProvider } from '@tanstack/react-query';
import { createBrowserHistory } from '@tanstack/react-router';
import { act } from '@testing-library/react';
import { useEffect } from 'react';
import { expect, onTestFinished } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { SLOW_ANSWER_GRACE_MS } from '@/lib/cloud-connection';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import {
  type DesktopBridgeStandInAnswers,
  installDesktopBridgeStandIn,
} from '@/lib/desktop-bridge-stand-in.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { closeShellRouter } from '../close-shell-router.test-helper';
import { DesktopWindowPage } from './DesktopWindowPage';
import { DesktopWindowRoot } from './DesktopWindowRoot';
import {
  answerDesktopAccount,
  appMembers,
  DESKTOP_CLOUD_SERVER,
} from './desktop-window.test-helper';
import { PageOnceLoaded } from './PageOnceLoaded';
import { type DesktopWindowStart, startDesktopWindowPage } from './start-desktop-window';

const OWN_WORKSPACE = {
  id: 'ws_northwind',
  name: 'Northwind',
  alias: 'northwind',
  description: '',
  role: 'member' as const,
  kind: 'team' as const,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
  capabilities: {
    ...workspaceCapabilities(
      workspaceCapabilityInputs({
        permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
      }),
    ).capabilities,
    leave: { allowed: true, reasons: [] },
  },
};

export const OWN_PAGE = `/${OWN_WORKSPACE.alias}`;

export function signedInToAWorkspace(
  endpoint: LocalEndpointStandIn,
  answered: Promise<void> = Promise.resolve(),
): void {
  answerDesktopAccount(endpoint, () => true);
  endpoint.answerLocal('account.get', async () => {
    await answered;
    return {
      kind: 'signed_in',
      cloudOrigin: DESKTOP_CLOUD_SERVER,
      accountId: SETTINGS_API_ACCOUNT.id,
      email: SETTINGS_API_ACCOUNT.email,
      saved: true,
    };
  });
  endpoint.answerCloud('workspaces.list', () => ({ items: [OWN_WORKSPACE], nextCursor: null }));
  endpoint.answerCloud('workspaces.get', () => OWN_WORKSPACE);
  endpoint.answerCloud('workspaces.brains.list', () => ({ items: [], nextCursor: null }));
}

export interface StartingDesktopWindowOptions {
  readonly windowKind: OkDesktopWindowKind;
  readonly prepare: (endpoint: LocalEndpointStandIn) => void;
  readonly startTarget?: WindowTarget;
  readonly loneFileSession?: LoneFileSession;
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly members?: Partial<OkDesktopBridge>;
}

function holdTheWaitForASlowAnswer(): () => void {
  const schedule = window.setTimeout;
  const held: (() => void)[] = [];
  const holdWaits = (handler: TimerHandler, delay?: number, ...values: unknown[]) => {
    if (delay !== SLOW_ANSWER_GRACE_MS || typeof handler !== 'function')
      return schedule(handler, delay, ...values);
    held.push(() => handler(...values));
    return schedule(() => {}, 0);
  };
  window.setTimeout = Object.assign(holdWaits, schedule);
  onTestFinished(() => {
    window.setTimeout = schedule;
  });
  return () => {
    if (held.length === 0) throw new Error('The window is not waiting for a slow answer.');
    for (const pass of held.splice(0)) pass();
  };
}

export function installStartingDesktopWindow(options: StartingDesktopWindowOptions) {
  startPageSessionAfresh();
  const passTheWaitForASlowAnswer = holdTheWaitForASlowAnswer();
  const endpoint = createLocalEndpointStandIn();
  options.prepare(endpoint);
  endpoint.holdNoneYet();
  installDesktopBridgeStandIn({
    windowKind: options.windowKind,
    localEndpoint: endpoint.inputs.endpoint,
    ...(options.startTarget === undefined ? {} : { startTarget: options.startTarget }),
    ...(options.loneFileSession === undefined ? {} : { loneFileSession: options.loneFileSession }),
    answers: options.answers ?? {},
    otherMembers: {
      ...appMembers(endpoint, async () => null),
      onServerRestarted: () => () => {},
      spellcheck: {
        toggle: async () => false,
        onChanged: () => () => {},
        onChangeProblem: () => () => {},
        languages: () => new Promise(() => {}),
      },
      ...options.members,
    },
  });
  const previousAddress = window.location.href;
  window.history.replaceState(null, '', '/');
  onTestFinished(() => {
    window.history.replaceState(null, '', previousAddress);
    toast.clearAll();
  });
  return { endpoint, passTheWaitForASlowAnswer };
}

function StartedWindow({ start }: { readonly start: DesktopWindowStart }) {
  useEffect(() => () => closeShellRouter(start.router), [start]);
  return <DesktopWindowRoot start={start} />;
}

export async function openStartingDesktopWindow(
  options: StartingDesktopWindowOptions & { readonly beforeStart?: () => void },
) {
  const { endpoint, passTheWaitForASlowAnswer } = installStartingDesktopWindow(options);
  options.beforeStart?.();
  const bridge = window.okDesktop;
  if (bridge === undefined) throw new Error('The bridge stand-in installed no bridge.');
  const history = createBrowserHistory();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => {
    history.destroy();
    root.remove();
  });
  const started = startDesktopWindowPage(bridge, history, {
    fetch: endpoint.inputs.fetch,
    WebSocket: endpoint.inputs.WebSocket,
  }).then((start) => <StartedWindow start={start} />);
  const load = () => started;
  const page = (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <DesktopWindowPage>
          <PageOnceLoaded load={load} />
        </DesktopWindowPage>
        <BaseToaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
  await act(async () => {
    renderWithI18n(page, { container: root });
  });
  return { endpoint, root, passTheWaitForASlowAnswer };
}

const QUIET_FRAMES = 30;

export async function pageWaitsForTheAccount(endpoint: LocalEndpointStandIn): Promise<void> {
  await expect
    .poll(() => endpoint.requests.map(({ url }) => url.pathname), { timeout: 10_000 })
    .toContain('/v1/local/account');
  let changes = 0;
  const watching = new MutationObserver(() => {
    changes += 1;
  });
  watching.observe(document.body, { childList: true, subtree: true });
  let seen = -1;
  for (let quiet = 0; quiet < QUIET_FRAMES; quiet += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const activity = changes + endpoint.requests.length;
    if (activity !== seen) quiet = 0;
    seen = activity;
  }
  watching.disconnect();
}

const OFFERS_SIGN_IN = /\b(?:sign|log) ?(?:in|up)\b|have an openknowledge account/i;

export function watchWhatThePageSays() {
  const said: string[] = [];
  const read = () => {
    for (const region of document.body.children) {
      if (!(region instanceof HTMLElement) || region.querySelector('[data-first-run-setup]'))
        continue;
      const text = region.innerText.trim();
      if (text !== '' && said.at(-1) !== text) said.push(text);
    }
    if (window.location.pathname.startsWith('/this-device')) said.push(window.location.pathname);
  };
  const watching = new MutationObserver(read);
  watching.observe(document.body, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  onTestFinished(() => watching.disconnect());
  read();
  return {
    said,
    ofAnotherAccount: () =>
      said.filter((text) => OFFERS_SIGN_IN.test(text) || text.startsWith('/this-device')),
  };
}
