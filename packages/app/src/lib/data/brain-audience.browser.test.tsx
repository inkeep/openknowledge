import { HocuspocusProvider } from '@hocuspocus/provider';
import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { MutationObserver } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { DocumentShare } from '@/components/share/DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  fakeShareApi,
  SARAH,
} from '@/components/share/share-api.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, initializeBrainScope } from '@/lib/brain-scope';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import { loadShareBrain, shareAccountClients } from '@/lib/share/share-reads';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import { brainActionOptions, brainAudienceChange } from './brain-actions';
import { queryClient } from './query-client';
import type { SettingsLayerScope } from './settings-keys';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ principal: { id: 'usr_sarah' } }),
}));
vi.mock('@/lib/document-link', () => ({
  documentLink: () => 'https://example.test/brain/launch-plan',
  useDocumentLinkAddress: () => null,
  useDocumentLinkAddressPending: () => false,
}));

const scope: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SARAH.userId,
  workspaceId: 'ws_inkeep',
  brainId: BRAIN_ID,
  brainPath: BRAIN_PATH,
};

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

interface Scenario {
  readonly name: string;
  readonly initial: 'team' | 'restricted';
  readonly target: 'team' | 'restricted';
  readonly fileAccess: 'restricted' | 'workspace';
  readonly expected: string;
}

const scenarios: readonly Scenario[] = [
  {
    name: 'restricting a team brain refreshes Share in the same page session',
    initial: 'team',
    target: 'restricted',
    fileAccess: 'restricted',
    expected: 'Only people with access',
  },
  {
    name: 'restricting a team brain preserves a file opened to the workspace',
    initial: 'team',
    target: 'restricted',
    fileAccess: 'workspace',
    expected: 'Everyone in Inkeep',
  },
  {
    name: 'opening a restricted brain to its workspace refreshes Share in the same page session',
    initial: 'restricted',
    target: 'team',
    fileAccess: 'restricted',
    expected: 'Everyone in Inkeep',
  },
];

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  initializeBrainScope({ brainPath: BRAIN_PATH });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: pageCloudServer(), accountId: SARAH.userId },
      workspaceId: 'ws_inkeep',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Launch',
  });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: SARAH.userId,
    displayName: 'Sarah',
    displayEmail: 'sarah@example.test',
    display_name: 'Sarah',
    display_email: 'sarah@example.test',
    source: 'authenticated',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
});

afterEach(async () => {
  cleanup();
  await queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

for (const scenario of scenarios) {
  test(scenario.name, async () => {
    const { initial, target, fileAccess, expected } = scenario;
    const replies = {
      team: fakeShareApi({
        role: 'owner',
        audience: 'team',
        generalAccess: fileAccess,
        access: [],
      }),
      restricted: fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess: fileAccess,
        access: [],
      }),
    };
    let audience = initial;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (
        request.method === 'PUT' &&
        new URL(request.url).pathname === `/v1/brains/${BRAIN_ID}/audience`
      ) {
        expect(await request.json()).toEqual({
          audience: target,
          ifMatch: '"audience-1"',
          keep: [],
        });
        audience = target;
        return Response.json({ brainId: BRAIN_ID, audience: target });
      }
      const address = new URL(request.url);
      const served = `${canonicalCloudBrainPath(BRAIN_ID)}/v1/`;
      if (address.pathname.startsWith(served))
        address.pathname = address.pathname.replace(served, `${BRAIN_PATH}/v1/`);
      return replies[audience].fetch(new Request(address, request));
    });
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
    const provider = new HocuspocusProvider({
      ...UNCONNECTED_SOCKET,
      name: 'launch-plan',
      document,
      awareness: null,
    });
    onTestFinished(() => provider.destroy());
    render(
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare documentPath="launch-plan" provider={provider} />
        </PublishSiteProvider>
      </I18nProvider>,
    );

    const control = await screen.findByTestId('share-control');
    await userEvent.click(control);
    const first = await screen.findByTestId('share-dialog');
    await waitFor(() =>
      expect(within(first).getByTestId('share-general-access').textContent).toContain(
        initial === 'team' ? 'Everyone in Inkeep' : 'Only people with access',
      ),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());

    const { accountApi } = await shareAccountClients();
    const mutation = new MutationObserver(
      queryClient,
      brainActionOptions({ accountApi, brainApi: () => accountApi }, brainAudienceChange, scope),
    );
    await act(async () => {
      await mutation.mutate(
        target === 'restricted'
          ? {
              audience: target,
              audienceEtag: '"audience-1"',
              keep: [],
              dropped: [],
            }
          : { audience: target, audienceEtag: '"audience-1"' },
      );
    });
    expect(audience).toBe(target);
    await userEvent.click(control);
    const dialog = await screen.findByTestId('share-dialog');
    const generalAccess = () => within(dialog).getByTestId('share-general-access');
    await waitFor(() => expect(generalAccess().textContent).toContain(expected));
    await waitFor(() =>
      expect(
        within(generalAccess()).queryByRole('button', { name: `Workspace access: ${expected}` }) !==
          null,
      ).toBe(target === 'restricted'),
    );
    expect(await loadShareBrain()).toMatchObject({ audience: target });
  });
}
