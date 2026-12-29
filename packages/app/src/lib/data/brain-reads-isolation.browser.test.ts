import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { QueryKey } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { assetMissingReadOptions } from '@/editor/components/image-target-existence';
import { previewTextReadOptions } from '@/editor/link-preview/internal-doc-preview';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { brainServerReadOptions, brainServerStatusReadOptions } from '@/lib/server-info-read';
import {
  documentAccessReadOptions,
  documentInvitationsReadOptions,
  shareBrainReadOptions,
  shareWorkspacesReadOptions,
} from '@/lib/share/share-reads';
import { agentCatalogReadOptions } from './agent-catalog';
import { pageBrainReadScope, useAccountReadRoot } from './brain-read-scope';
import { endAccountSession } from './end-account-session';
import {
  backlinkCountReadOptions,
  backlinksReadOptions,
  forwardLinksReadOptions,
  hubsReadOptions,
  linkGraphReadOptions,
  orphansReadOptions,
} from './graph-reads';
import { pageHeadingsReadOptions } from './page-headings';
import { queryClient } from './query-client';
import { DEVICE_ROOT } from './query-roots';
import { discoveredSkillsReadOptions, popularSkillsReadOptions } from './skill-registry-reads';
import { uploadProgressReadOptions } from './upload-progress';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const HANDBOOK = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ROADMAP = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function show(accountId: string, brainId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: brainId,
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', accountId));
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function accountRoot(): QueryKey {
  return renderHook(() => useAccountReadRoot()).result.current;
}

const BRAIN_READS: readonly (readonly [string, () => QueryKey])[] = [
  ['backlinks', () => backlinksReadOptions(pageBrainReadScope(), 'notes.md').queryKey],
  ['a backlink count', () => backlinkCountReadOptions(pageBrainReadScope(), 'notes.md').queryKey],
  ['forward links', () => forwardLinksReadOptions(pageBrainReadScope(), 'notes.md').queryKey],
  ['disconnected pages', () => orphansReadOptions(pageBrainReadScope(), 'both').queryKey],
  ['hubs', () => hubsReadOptions(pageBrainReadScope(), 50).queryKey],
  [
    'the graph around a page',
    () => linkGraphReadOptions(pageBrainReadScope(), { path: 'notes.md', degrees: 2 }).queryKey,
  ],
  ['the whole graph', () => linkGraphReadOptions(pageBrainReadScope(), null).queryKey],
  ['a link preview', () => previewTextReadOptions(pageBrainReadScope(), 'notes.md').queryKey],
  [
    'whether a file is missing',
    () => assetMissingReadOptions(pageBrainReadScope(), '/clip.mp4').queryKey,
  ],
  [
    "an upload's progress",
    () =>
      uploadProgressReadOptions(pageBrainReadScope(), {
        path: 'harbor.jpg',
        modified: '2026-10-01T00:00:00.000Z',
      }).queryKey,
  ],
  ['page headings', () => pageHeadingsReadOptions(pageBrainReadScope(), 'notes.md').queryKey],
  ['the agent catalog', () => agentCatalogReadOptions(pageBrainReadScope()).queryKey],
  ["the brain's server", () => brainServerReadOptions(pageBrainReadScope()).queryKey],
  ["the server's status", () => brainServerStatusReadOptions(pageBrainReadScope()).queryKey],
  ['file access', () => documentAccessReadOptions(pageBrainReadScope(), 'doc').queryKey],
  [
    'file invitations',
    () =>
      documentInvitationsReadOptions(pageBrainReadScope(), {
        workspaceId: 'workspace',
        documentId: 'doc',
      }).queryKey,
  ],
  [
    'the shared brain',
    () => shareBrainReadOptions(pageBrainReadScope(), { includeUsage: false }).queryKey,
  ],
  [
    'the shared brain with its usage',
    () => shareBrainReadOptions(pageBrainReadScope(), { includeUsage: true }).queryKey,
  ],
];

const ACCOUNT_READS: readonly (readonly [string, () => QueryKey])[] = [
  ['workspaces', () => shareWorkspacesReadOptions(pageBrainReadScope()).queryKey],
  ['popular skills', () => popularSkillsReadOptions(accountRoot(), 24).queryKey],
  ['discovered skills', () => discoveredSkillsReadOptions(accountRoot()).queryKey],
];

beforeEach(() => show('ada', HANDBOOK));

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetPageAccountForTests();
});

describe('what this page read for an account', () => {
  test.each([...BRAIN_READS, ...ACCOUNT_READS])(
    'a sign-out removes %s, and leaves what belongs to this computer',
    async (_name, keyOf) => {
      const key = keyOf();
      const onThisComputer = [DEVICE_ROOT, 'brains'];
      queryClient.setQueryData(key, "ada's answer");
      queryClient.setQueryData(onThisComputer, 'kept');
      expect(queryClient.getQueryData(keyOf())).toBe("ada's answer");

      await endAccountSession();

      expect(queryClient.getQueryData(key)).toBeUndefined();
      expect(queryClient.getQueryData(onThisComputer)).toBe('kept');
    },
  );

  test.each([...BRAIN_READS, ...ACCOUNT_READS])(
    '%s never answers for another account in the same brain',
    (_name, keyOf) => {
      queryClient.setQueryData(keyOf(), "ada's answer");
      show('grace', HANDBOOK);
      expect(queryClient.getQueryData(keyOf())).toBeUndefined();
      show('ada', HANDBOOK);
      expect(queryClient.getQueryData(keyOf())).toBe("ada's answer");
    },
  );

  test.each(BRAIN_READS)('%s of one brain never answers in another', (_name, keyOf) => {
    queryClient.setQueryData(keyOf(), 'handbook');
    show('ada', ROADMAP);
    expect(queryClient.getQueryData(keyOf())).toBeUndefined();
    show('ada', HANDBOOK);
    expect(queryClient.getQueryData(keyOf())).toBe('handbook');
  });
});
