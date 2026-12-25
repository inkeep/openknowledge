import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { setCommentsAvailable } from '@/comments/provider';
import { Command, CommandList } from '@/components/ui/command';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { initializeBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommandPaletteMentionResults } from './CommandPaletteMentionResults';

afterEach(() => {
  cleanup();
  __resetMentionDirectoryForTests();
  queryClient.clear();
  setCommentsAvailable(false);
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

function renderPeople() {
  renderWithI18n(
    <Command label="Search" query="" onQueryChange={() => {}} resetHighlightKey="">
      <CommandList>
        <CommandPaletteMentionResults
          query=""
          picked={null}
          onPickPerson={() => {}}
          onOpenDoc={() => {}}
        />
      </CommandList>
    </Command>,
  );
}

test('guest mention picker shows a direct collaborator without an email', async () => {
  const meta = markPageAsCloudWeb();
  onTestFinished(() => meta.remove());
  const id = '0a0b0c0d-0000-4000-8000-000000000001';
  setBrowserBrainId(id);
  bindBrowserBrainPrincipal({
    ...brainPrincipalFor('editor'),
    ...brainCapabilities({
      kind: 'role',
      standing: 'guest',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
  setCommentsAvailable(true);
  const workspaceId = 'ws_studio';
  const fake = installSettingsApi({
    brains: [
      {
        brainId: id,
        alias: 'design',
        name: 'Design',
        workspaceId,
        guestWorkspace: { alias: 'studio', name: 'Studio' },
        role: 'editor',
        audience: 'team',
        people: [
          {
            userId: 'usr_olu000000001',
            name: 'Olu',
            email: 'olu@studio.test',
            role: 'owner',
            workspaceIds: [workspaceId],
          },
          {
            userId: 'usr_lee000000001',
            name: 'lee@studio.test',
            email: 'lee@studio.test',
            role: 'editor',
            workspaceIds: [workspaceId],
          },
          {
            userId: 'usr_ivy000000001',
            name: 'Ivy',
            email: 'ivy@studio.test',
            role: null,
            workspaceIds: [workspaceId],
          },
          {
            userId: 'usr_vic000000001',
            name: 'Vic',
            email: 'vic@studio.test',
            role: 'viewer',
            workspaceIds: [workspaceId],
          },
        ],
      },
    ],
  });
  onTestFinished(() => fake.uninstall());
  renderPeople();
  const option = page.getByRole('option', { name: 'Olu', exact: true });
  await expect.element(option).toBeVisible();
  await expect.element(page.getByRole('option', { name: 'Someone', exact: true })).toBeVisible();
  await expect.element(page.getByRole('option', { name: /Sam.*sam@example.com/ })).toBeVisible();
  expect(page.getByRole('option').elements()).toHaveLength(3);
  const requested = fake.requests.map((request) => request.operation);
  expect(requested).toContain('brains.mentionCandidates.list');
  expect(requested).not.toContain('brains.members.list');
});

test.each(['success', 'failure'])(
  'the palette waits for Viewer eligibility on workspace %s',
  async (outcome) => {
    const meta = markPageAsCloudWeb();
    onTestFinished(() => meta.remove());
    setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000001');
    setCommentsAvailable(true);
    const viewer = { userId: 'usr_vera00000001', displayName: 'Vera', email: 'vera@example.test' };
    const workspace = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.searchParams.get('accessFrom') === 'workspace') {
        requested.resolve();
        return workspace.promise;
      }
      return Response.json(
        brainMemberPage([
          { userId: 'usr_olu000000001', displayName: 'Olu' },
          { ...viewer, role: 'viewer' },
          { userId: 'usr_brie00000001', displayName: 'Brie', role: 'viewer' },
        ]),
      );
    });
    renderPeople();
    await requested.promise;
    await expect.element(page.getByText('Loading people')).toBeVisible();
    if (outcome === 'failure') {
      workspace.resolve(publicApiError(403, 'FORBIDDEN', 'Access denied'));
      await expect.element(page.getByText(/Failed to load people/)).toBeVisible();
      return;
    }
    workspace.resolve(
      Response.json(
        brainMemberPage([{ ...viewer, displayName: 'Old name', email: 'old@example.test' }]),
      ),
    );
    await expect
      .element(page.getByRole('option', { name: /Vera.*vera@example.test/ }))
      .toBeVisible();
    await expect.element(page.getByRole('option', { name: /Olu/ })).toBeVisible();
    expect(page.getByRole('option', { name: /Brie/ }).elements()).toHaveLength(0);
  },
);

test.each(['alex@example.test', '  ALEX@EXAMPLE.TEST  ', 'Alex Rivera'])(
  'shows a palette email once and preserves a distinct name: %s',
  async (displayName) => {
    const person = {
      userId: 'usr_alex',
      displayName,
      email: 'alex@example.test',
      mentionToken: '<@usr_alex>',
    };
    setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000001');
    initializeBrainScope({ brainPath: '/acme/docs' });
    setCommentsAvailable(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          candidates: [person],
          people: [{ userId: person.userId, displayName, removed: false }],
        }),
      ),
    );
    renderPeople();
    const option = page.getByRole('option', { name: /alex/i });
    await expect.element(option).toBeVisible();
    expect(option.getByText(/alex@example\.test/i).elements()).toHaveLength(1);
    if (displayName === 'Alex Rivera') {
      await expect.element(option.getByText(displayName, { exact: true })).toBeVisible();
    }
  },
);

test('docs mentioning a person say that the list is cut, also when the page looked for is not among them', async () => {
  const person = {
    userId: 'usr_alex',
    displayName: 'Alex Rivera',
    email: null,
    mentionToken: '<@usr_alex>',
  };
  setBrowserBrainId('0a0b0c0d-0000-4000-8000-000000000001');
  let mentioning = 51;
  vi.stubGlobal('fetch', async () =>
    Response.json({
      items: Array.from({ length: mentioning }, (_, index) => ({
        kind: 'document',
        path: `week-${index}.md`,
        title: `Week ${index}`,
      })),
    }),
  );
  const renderDocs = (filter: string) =>
    renderWithI18n(
      <Command label="Search" query="" onQueryChange={() => {}} resetHighlightKey="">
        <CommandList>
          <CommandPaletteMentionResults
            query={`${person.displayName} ${filter}`}
            picked={person}
            onPickPerson={() => {}}
            onOpenDoc={() => {}}
          />
        </CommandList>
      </Command>,
    );
  const cut = page.getByText(
    'This list can be incomplete, because a brain has more entries than one answer holds.',
    { exact: true },
  );
  const noMatches = page.getByText('No matches.', { exact: true });

  renderDocs('week-50');
  await expect.element(noMatches).toBeVisible();
  await expect.element(cut).toBeVisible();
  cleanup();

  renderDocs('');
  await expect.element(page.getByRole('option')).toHaveLength(50);
  await expect.element(cut).toBeInTheDocument();
  cleanup();
  queryClient.clear();

  mentioning = 50;
  renderDocs('week-50');
  await expect.element(noMatches).toBeVisible();
  expect(cut.query()).toBeNull();
});
