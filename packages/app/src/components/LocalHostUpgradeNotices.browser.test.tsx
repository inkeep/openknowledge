import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { EarlierBrainsNotice, SetAsideBrainNotice } from '@/components/LocalHostUpgradeNotices';
import { dynamicActivate } from '@/lib/activate-locale';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  resetLocalHostUpgradeNoticesForTests,
  setEarlierBrainDatabases,
  setSetAsideBrainDatabase,
} from '@/lib/local-host-upgrade-notices';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from './header-banner-toast.test-helper';

const SET_ASIDE = '/home/me/.openknowledge/projects/older/project.sqlite';
const EARLIER = '/home/me/.openknowledge/projects/earlier/project.sqlite';
const DOCS_PAGE = 'https://openknowledge.com/docs/reference/local-host-upgrade';
const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showLocalBrain(id: string): void {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  act(() => switchBrainScope({ brainPath: null }));
  act(() =>
    enterBrain({
      brain: { host: 'device', brainId },
      server: 'http://127.0.0.1:4100',
    }),
  );
}

function renderNotices(children: ReactNode) {
  return renderWithI18n(
    <>
      <BannerToaster />
      {children}
    </>,
  );
}

async function dismiss(testId: string): Promise<void> {
  await userEvent.click(closeToastButton(await screen.findByTestId(testId)));
  await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull());
}

async function expectNoNotice(testId: string): Promise<void> {
  await settleBannerToasts();
  expect(screen.queryByTestId(testId)).toBeNull();
}

afterEach(async () => {
  await closeBannerToasts();
  vi.restoreAllMocks();
  act(() => resetLocalHostUpgradeNoticesForTests());
  act(() => switchBrainScope({ brainPath: null }));
  localStorage.clear();
});

describe('what the notices say', () => {
  test('where changes an older version made were set aside, and where earlier brains are kept, with the guide', async () => {
    const earlier = ['earlier', 'second', 'third'].map(
      (name) => `/home/me/.openknowledge/projects/${name}/project.sqlite`,
    );
    act(() => {
      setSetAsideBrainDatabase(SET_ASIDE);
      setEarlierBrainDatabases(earlier);
    });
    renderNotices(
      <>
        <SetAsideBrainNotice />
        <EarlierBrainsNotice />
      </>,
    );
    const setAside = page.getByTestId('set-aside-project-notice');
    const kept = page.getByTestId('earlier-projects-notice');
    await expect
      .element(setAside)
      .toMatchTextContent('An older version of OpenKnowledge had opened this folder');
    await expect.element(setAside).toMatchTextContent('set aside');
    await expect
      .element(kept)
      .toMatchTextContent(
        'Comments, version history and Trash from an earlier brain may be missing here.',
      );
    await expect.element(kept).toMatchTextContent('The files in this folder are intact.');
    await expect
      .element(kept)
      .toMatchTextContent(
        `Earlier database files are kept at ${earlier[0]}, ${earlier[1]}, and ${earlier[2]}.`,
      );
    await expect.element(kept).toMatchTextContent('not delete them');

    const paths = [setAside, kept].flatMap((notice) => [
      ...notice.element().querySelectorAll('code'),
    ]);
    expect(
      paths.map((path) => [path.textContent, path.dir, path.getAttribute('translate')]),
    ).toEqual([SET_ASIDE, ...earlier].map((path) => [path, 'ltr', 'no']));
    for (const notice of [setAside, kept])
      await expect
        .element(notice.getByRole('link', { name: 'How OpenKnowledge upgrades local folders' }))
        .toHaveAttribute(
          'href',
          notice === kept ? `${DOCS_PAGE}#notices-about-kept-databases` : DOCS_PAGE,
        );
  });

  test('nothing when the host reports nothing', async () => {
    act(() => {
      setSetAsideBrainDatabase(undefined);
      setEarlierBrainDatabases(undefined);
    });
    renderNotices(
      <>
        <SetAsideBrainNotice />
        <EarlierBrainsNotice />
      </>,
    );
    await expectNoNotice('set-aside-project-notice');
    await expectNoNotice('earlier-projects-notice');
  });

  test('the French upgrade link fits a narrow notice and opens the guide on desktop', async ({
    onTestFinished,
  }) => {
    const size = [innerWidth, innerHeight] as const;
    onTestFinished(async () => {
      await dynamicActivate('en');
      await page.viewport(...size);
    });
    await page.viewport(320, 800);
    await dynamicActivate('fr');
    const openExternal = vi.fn(async (_url: string) => {});
    vi.stubGlobal('okDesktop', { shell: { openExternal }, config: {} });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    renderNotices(<SetAsideBrainNotice />);
    const card = page.getByTestId('set-aside-project-notice');
    const link = card.getByRole('link', {
      name: 'Comment OpenKnowledge met à niveau les dossiers locaux',
    });
    await expect.element(link).toBeVisible();
    await document.fonts.ready;
    const bounds = card.element().getBoundingClientRect();
    const anchor = link.element().getBoundingClientRect();
    expect(anchor.left).toBeGreaterThanOrEqual(bounds.left);
    expect(anchor.right).toBeLessThanOrEqual(bounds.right);
    expect(link.element()).toHaveAttribute('href', DOCS_PAGE);
    await link.click();
    expect(openExternal).toHaveBeenCalledWith(DOCS_PAGE);
    expect(card.element()).toBeVisible();
  });
});

describe('dismissing a notice', () => {
  test.each([
    {
      testId: 'set-aside-project-notice',
      report: () => setSetAsideBrainDatabase(SET_ASIDE),
      notice: <SetAsideBrainNotice />,
    },
    {
      testId: 'earlier-projects-notice',
      report: () => setEarlierBrainDatabases([EARLIER]),
      notice: <EarlierBrainsNotice />,
    },
  ])(
    'holds for the shown brain on this device across reloads, while another brain still shows the $testId',
    async ({ testId, report, notice }) => {
      showLocalBrain(LOCAL_BRAIN);
      act(report);
      const first = renderNotices(notice);
      await dismiss(testId);
      first.unmount();

      act(() => resetLocalHostUpgradeNoticesForTests());
      act(report);
      const reloaded = renderNotices(notice);
      await expectNoNotice(testId);
      reloaded.unmount();

      showLocalBrain(OTHER_LOCAL_BRAIN);
      act(report);
      renderNotices(notice);
      expect(await screen.findByTestId(testId)).toBeTruthy();
    },
  );

  test('a later set-aside database in a brain whose earlier notice was dismissed is shown again', async () => {
    showLocalBrain(LOCAL_BRAIN);
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    renderNotices(<SetAsideBrainNotice />);
    await dismiss('set-aside-project-notice');

    act(() => setSetAsideBrainDatabase('/home/me/.openknowledge/projects/newer/project.sqlite'));
    expect((await screen.findByTestId('set-aside-project-notice')).textContent).toContain('newer');
  });

  test('a dismissal the device cannot store still hides the notice for this session', async () => {
    showLocalBrain(LOCAL_BRAIN);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    act(() => setSetAsideBrainDatabase(SET_ASIDE));
    const first = renderNotices(<SetAsideBrainNotice />);
    await dismiss('set-aside-project-notice');
    first.unmount();
    renderNotices(<SetAsideBrainNotice />);
    await expectNoNotice('set-aside-project-notice');
  });

  test('dismissing one notice leaves the other, and both stay away once each is dismissed', async () => {
    showLocalBrain(LOCAL_BRAIN);
    const reportBoth = () => {
      setSetAsideBrainDatabase(SET_ASIDE);
      setEarlierBrainDatabases([EARLIER]);
    };
    act(reportBoth);
    renderNotices(
      <>
        <SetAsideBrainNotice />
        <EarlierBrainsNotice />
      </>,
    );
    await screen.findByTestId('earlier-projects-notice');
    await dismiss('set-aside-project-notice');
    await settleBannerToasts();
    expect(screen.getByTestId('earlier-projects-notice')).toBeTruthy();

    await dismiss('earlier-projects-notice');
    act(() => resetLocalHostUpgradeNoticesForTests());
    act(reportBoth);
    await expectNoNotice('set-aside-project-notice');
    await expectNoNotice('earlier-projects-notice');
  });
});
