import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { Warning } from '@inkeep/openknowledge-core/public-api';
import { cleanup, isInaccessible } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { initializeBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { readPageForDocument } from '@/lib/publish/site-api';
import { toast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DocumentShare } from '../share/DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  fakeShareApi,
  OTHER_DOCUMENT_ID,
  SARAH,
} from '../share/share-api.test-helper';
import { PublishSiteProvider } from './PublishSite';
import { type SiteRequest, type SiteRoutes, siteRoutes } from './site-routes.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ principal: { id: SARAH.userId } }),
}));

const UNCONFIRMED =
  "Could not confirm the change. Check the page's publish status before trying again.";
const UNPUBLISH_UNCONFIRMED =
  "It isn't clear whether the page was unpublished. Reload the page to check.";
const OWNERS_ONLY = 'Only brain owners can publish this page.';
const NOT_FINISHED = 'The publish did not finish. Try again.';
const STILL_RUNNING = 'Another publish of this brain is still running. Try again in a moment.';
const SITE_FULL =
  'This site has reached its limit of 2,048 published pages. Unpublish a page, then publish again.';
const NOT_AS_WRITTEN = 'This page cannot be published as written.';
const LINK_WARNING: Warning = {
  code: 'site_link_unavailable',
  detail:
    'Some links are shown as plain text on the published page. Review the page before sharing.',
};
const NOT_ALLOWED = ['INSUFFICIENT_ROLE', 'Your role does not allow this action.'] as const;
const DESCRIPTION = 'What the first week looks like.';
const PUBLISHED_NAME = 'Share. Published to the web';
const NOT_PUBLISHED_NAME = 'Share. Only people with access';

function openDocument(id: string, path: string, title: string) {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, id);
  const source = document.getText('source');
  source.insert(
    0,
    `---\ntitle: ${title}\ndescription: ${DESCRIPTION}\n---\n\nWelcome to the team.\n`,
  );
  onTestFinished(() => document.destroy());
  return {
    id,
    path,
    title,
    source: () => source.toString(),
    write: (text: string) => source.insert(source.length, text),
    provider: { document, on() {}, off() {} } as unknown as HocuspocusProvider,
  };
}

type OpenDocument = ReturnType<typeof openDocument>;

function shareControl(shown: OpenDocument, labelled = true) {
  return (
    <>
      <TooltipProvider>
        <PublishSiteProvider>
          <DocumentShare documentPath={shown.path} provider={shown.provider} labelled={labelled} />
        </PublishSiteProvider>
      </TooltipProvider>
      <BaseToaster />
    </>
  );
}

function openGuide() {
  const guide = openDocument(DOCUMENT_ID, 'onboarding.md', 'Onboarding guide');
  const rituals = openDocument(OTHER_DOCUMENT_ID, 'rituals.md', 'Team rituals');
  const site = siteRoutes(BRAIN_ID, [guide, rituals]);
  const share = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    return (
      (await site.answer(request)) ??
      share.fetch(new Request(request.url.replaceAll(OTHER_DOCUMENT_ID, DOCUMENT_ID), request))
    );
  });
  const view = renderWithI18n(shareControl(guide));
  return {
    site,
    guide,
    rituals,
    goTo: (next: OpenDocument) => view.rerender(shareControl(next)),
    showShareAsIcon: () => view.rerender(shareControl(guide, false)),
  };
}

const shareButton = page.getByTestId('share-control');
const dialog = page.getByTestId('share-dialog');
const tab = dialog.getByTestId('publish-tab');
const status = dialog.getByTestId('publish-status');
const reason = dialog.getByRole('alert');

function action(name: string) {
  return dialog.getByRole('button', { name, exact: true });
}

async function openPublishTab() {
  await shareButton.click();
  await dialog.getByRole('tab', { name: 'Publish' }).click();
  await expect.element(tab).toBeVisible();
}

async function closeDialog() {
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
}

async function arrived(site: SiteRoutes, request: SiteRequest, count = 1) {
  await expect
    .poll(() => site.asked(request), {
      message: `the site is asked to ${request}`,
      timeout: 10_000,
    })
    .toBeGreaterThanOrEqual(count);
}

function colorOf(mark: Locator) {
  return getComputedStyle(mark.element()).backgroundColor;
}

function notice(title: string, detail = title) {
  return page.getByRole('dialog', { name: title, includeHidden: true }).filter({ hasText: detail });
}

beforeAll(async () => {
  installShellClients();
  await page.viewport(1280, 800);
});

beforeEach(() => {
  queryClient.clear();
  setBrowserBrainId(BRAIN_ID);
  initializeBrainScope({ brainPath: BRAIN_PATH });
  window.history.pushState(null, '', `${BRAIN_PATH}/~/onboarding.md`);
});

async function earlierReadsLand() {
  await readPageForDocument(BRAIN_ID, crypto.randomUUID());
}

afterEach(async () => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  const site = siteRoutes(BRAIN_ID, []);
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return (await site.answer(request)) ?? beneath(request);
  });
  await earlierReadsLand();
  vi.unstubAllGlobals();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

test('a publish that does not go through says why, in the tab and in a toast that names the page', async () => {
  const { site, rituals } = openGuide();
  await openPublishTab();

  site.refuseNext('publish', publicApiError(403, ...NOT_ALLOWED));
  await action('Publish page').click();
  await expect.element(reason).toHaveTextContent(OWNERS_ONLY);
  await expect
    .element(notice('Could not publish the page', OWNERS_ONLY))
    .toMatchTextContent('Onboarding guide');

  site.refuseNext('publish', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error'));
  await action('Try again').click();
  await expect.element(dialog.getByTestId('publish-unconfirmed')).toHaveTextContent(UNCONFIRMED);
  await expect.element(reason).not.toBeInTheDocument();
  await expect.element(notice(UNCONFIRMED, 'Onboarding guide')).toBeInTheDocument();
  expect(site.asked('read-build')).toBe(0);

  site.buildAtOnce({ status: 'failed', errorCode: 'build_failed' });
  await action('Publish page').click();
  await expect.element(reason).toHaveTextContent(NOT_FINISHED);
  await expect
    .element(notice('Could not publish the page', NOT_FINISHED))
    .toMatchTextContent('Onboarding guide');

  await site.startBuild(rituals.id);
  await action('Try again').click();
  await expect.element(reason).toHaveTextContent(STILL_RUNNING);
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(NOT_PUBLISHED_NAME);
});

test('a full site asks to unpublish a page first, and Try again then reads as published even when the status of its build is refused', async () => {
  const { site } = openGuide();
  await openPublishTab();
  await expect.element(dialog.getByText('Anyone with the link can view this page.')).toBeVisible();
  const preview = dialog.getByTestId('publish-preview');
  await expect.element(preview).toMatchTextContent('Onboarding guide');
  await expect.element(preview).toMatchTextContent(DESCRIPTION);
  expect(isInaccessible(preview.getByText(DESCRIPTION).element())).toBe(true);
  site.buildAtOnce({ status: 'failed', errorCode: 'site_page_limit' });
  await action('Publish page').click();
  await expect.element(reason).toHaveTextContent(SITE_FULL);

  site.refuseNext('read-build', publicApiError(403, ...NOT_ALLOWED));
  site.buildAtOnce({ status: 'ready', warnings: [LINK_WARNING] });
  await action('Try again').click();

  await expect.element(dialog.getByRole('listitem')).toHaveTextContent(LINK_WARNING.detail);
  await expect.element(status).toMatchTextContent(/^Live/);
  await expect.element(reason).not.toBeInTheDocument();
  const published = notice('Page published', 'Onboarding guide');
  await expect.element(published).toBeInTheDocument();
  expect(published.getByRole('button', { name: 'Show details', includeHidden: true }).query()).toBe(
    null,
  );
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(PUBLISHED_NAME);
});

test('a publish goes on after its dialog closes and another page opens, and its toast leads back', async () => {
  const { site, guide, rituals, goTo } = openGuide();
  await openPublishTab();
  const acceptPublish = site.answerNextSlowly('publish');
  await action('Publish page').click();
  await expect.element(action('Publishing')).toHaveAttribute('aria-disabled', 'true');
  await expect.element(dialog.getByRole('status')).toHaveTextContent('Publishing.');
  await arrived(site, 'publish');
  await closeDialog();
  await expect.element(shareButton).toHaveFocus();

  goTo(rituals);
  const answerBuild = site.answerNextSlowly('read-build');
  acceptPublish();
  await arrived(site, 'read-build');
  goTo(guide);
  await openPublishTab();
  await expect.element(action('Publishing')).toBeVisible();
  await closeDialog();

  goTo(rituals);
  window.history.pushState(null, '', `${BRAIN_PATH}/~/rituals.md`);
  await openPublishTab();
  await expect.element(action('Publish page')).toBeVisible();
  site.finishBuild(guide.id, { status: 'ready', warnings: [LINK_WARNING] });
  answerBuild();
  const published = notice('Page published', 'Onboarding guide');
  const details = published.getByRole('button', { name: 'Show details', includeHidden: true });
  await expect.element(details).toBeInTheDocument();
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(NOT_PUBLISHED_NAME);
  expect(window.location.pathname).toBe(`${BRAIN_PATH}/~/rituals.md`);
  await details.click();
  expect(window.location.pathname).toBe(`${BRAIN_PATH}/~/onboarding.md`);
  goTo(guide);
  await expect.element(dialog.getByRole('listitem')).toHaveTextContent(LINK_WARNING.detail);
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(PUBLISHED_NAME);
  expect(site.asked('publish')).toBe(1);

  goTo(rituals);
  await expect.element(shareButton).toHaveAccessibleName(NOT_PUBLISHED_NAME);
  goTo(guide);
  await earlierReadsLand();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(shareButton).toHaveAccessibleName(PUBLISHED_NAME);
});

test('a build that fails while another page is open is reported there and explained on return', async () => {
  const { site, guide, rituals, goTo } = openGuide();
  await openPublishTab();
  const answerBuild = site.answerNextSlowly('read-build');
  await action('Publish page').click();
  await arrived(site, 'read-build');
  await closeDialog();

  goTo(rituals);
  site.finishBuild(guide.id, { status: 'failed', errorCode: 'page_refused' });
  answerBuild();
  await expect
    .element(notice('Could not publish the page', NOT_AS_WRITTEN))
    .toMatchTextContent('Onboarding guide');
  goTo(guide);
  await openPublishTab();
  await expect.element(reason).toHaveTextContent(NOT_AS_WRITTEN);
  await expect.element(action('Try again')).toBeVisible();
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(NOT_PUBLISHED_NAME);
});

test('a page that just went live stays live when the next read fails and an earlier one answers late', async () => {
  const { site, guide } = openGuide();
  await openPublishTab();
  await arrived(site, 'read-page', 2);
  await expect.element(action('Publish page')).toBeVisible();
  const deliverEarlierRead = site.deliverNextLate('read-page');
  const answerBuild = site.answerNextSlowly('read-build');
  await action('Publish page').click();
  await arrived(site, 'read-page', 3);
  await arrived(site, 'read-build');

  site.refuseNext('read-page', publicApiError(503, 'SERVICE_UNAVAILABLE', 'Try again later'));
  site.finishBuild(guide.id, { status: 'ready' });
  answerBuild();
  await expect.element(notice('Page published', 'Onboarding guide')).toBeInTheDocument();
  expect(site.asked('read-page')).toBe(4);
  deliverEarlierRead();
  await earlierReadsLand();

  await expect
    .element(dialog.getByRole('textbox', { name: 'Page address' }))
    .toHaveValue(site.addressOf(guide.id));
  await action('Unpublish').click();
  await action('Unpublish').click();
  await expect.element(action('Publish page')).toBeVisible();
  expect(site.asked('unpublish')).toBe(1);
});

test('a page someone unpublished stays unpublished when the answer that it went live arrives late', async () => {
  const { site, guide } = openGuide();
  await openPublishTab();
  const deliverLive = site.deliverNextLate('read-build');
  site.buildAtOnce({ status: 'ready' });
  await action('Publish page').click();
  await arrived(site, 'read-build');
  await expect.element(status).toMatchTextContent(/^Live/);

  site.unpublishNow(guide.id);
  await closeDialog();
  await openPublishTab();
  await expect.element(status).not.toBeInTheDocument();
  await expect.element(action('Publishing')).toBeVisible();
  const reads = site.asked('read-page');
  site.refuseNext('read-page', publicApiError(503, 'SERVICE_UNAVAILABLE', 'Try again later'));
  deliverLive();
  await expect.element(notice('Page published', 'Onboarding guide')).toBeInTheDocument();
  expect(site.asked('read-page')).toBe(reads + 1);

  await expect.element(action('Publish page')).toBeVisible();
  await expect.element(status).not.toBeInTheDocument();
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(NOT_PUBLISHED_NAME);
});

test('a live page offers Publish changes while it differs from what was published', async () => {
  const { site, guide, goTo, showShareAsIcon } = openGuide();
  await site.publishNow(guide.id);
  await openPublishTab();
  await expect.element(tab).toHaveAttribute('data-edits', 'current');
  await expect.element(action('Unpublish')).toBeVisible();
  await expect.element(action('Publish changes')).not.toBeInTheDocument();
  const markInTab = status.getByTestId('publish-status-dot');
  const live = colorOf(markInTab);
  showShareAsIcon();
  await expect.element(shareButton).toHaveTextContent('');
  const markOnIcon = shareButton.getByTestId('share-control-published');
  const liveOnIcon = colorOf(markOnIcon);

  guide.write('\nWe are glad you are here.\n');
  await expect.element(dialog.getByText('Edited since the last publish.')).toBeVisible();
  site.buildAtOnce({ status: 'failed', errorCode: 'page_refused' });
  await action('Publish changes').click();
  await expect.element(reason).toHaveTextContent(NOT_AS_WRITTEN);
  await expect.element(status).toMatchTextContent(/^Live · Published/);
  expect(colorOf(markInTab)).not.toBe(live);
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(`${PUBLISHED_NAME} · Publish failed`);
  await expect.element(markOnIcon).toBeVisible();
  expect(colorOf(markOnIcon)).not.toBe(liveOnIcon);
  goTo(guide);
  await expect.element(shareButton).toHaveTextContent('Share');
  const markByLabel = shareButton.getByTestId('publish-status-dot');
  await expect.element(markByLabel).toBeVisible();
  expect(colorOf(markByLabel)).not.toBe(live);

  await openPublishTab();
  site.buildAtOnce({ status: 'ready' });
  await action('Try again').click();
  await expect.element(notice('Page updated', 'Onboarding guide')).toBeInTheDocument();
  await expect.element(tab).toHaveAttribute('data-edits', 'current');
  await expect.element(action('Unpublish')).toHaveFocus();
  await expect.element(dialog.getByText('Edited since the last publish.')).not.toBeInTheDocument();
  await expect.element(reason).not.toBeInTheDocument();

  guide.write('\nA teammate added this line.\n');
  await expect.element(action('Publish changes')).toBeVisible();
});

test('an unpublish is unconfirmed while the page is still served, keeps focus while it runs and ends as unpublished when only its answer is lost', async () => {
  const { site, guide } = openGuide();
  await site.publishNow(guide.id);
  await openPublishTab();
  await action('Unpublish').click();
  await expect.element(action('Keep published')).toHaveFocus();
  const announced = dialog.getByRole('status').element();
  site.refuseNext(
    'unpublish',
    publicApiError(504, 'WRITE_OUTCOME_UNKNOWN', 'The page may still be served. Try again.'),
  );
  await action('Unpublish').click();
  await expect.element(reason).toHaveTextContent(UNPUBLISH_UNCONFIRMED);
  await expect.element(action('Keep published')).toBeVisible();

  const loseAnswer = site.deliverNextLate(
    'unpublish',
    publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error'),
  );
  await expect.element(action('Unpublish')).toHaveFocus();
  expect(announced.textContent).toBe('');
  await userEvent.keyboard('{Enter}');

  const running = action('Unpublishing');
  await expect.element(running).toHaveFocus();
  await expect.element(running).toHaveAttribute('aria-disabled', 'true');
  await expect.poll(() => announced.textContent).toBe('Unpublishing');
  await userEvent.keyboard('{Enter}');
  loseAnswer();

  await expect.element(action('Publish page')).toBeVisible();
  await expect.element(notice('onboarding unpublished')).toBeInTheDocument();
  expect(shownNotices().map(({ title }) => title)).toEqual(['onboarding unpublished']);
  expect(site.asked('unpublish')).toBe(2);
  await closeDialog();
  await expect.element(shareButton).toHaveAccessibleName(NOT_PUBLISHED_NAME);
});
