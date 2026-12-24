import { CLOUD_WEB_BUILD_META_NAME } from '@inkeep/openknowledge-core/launcher-shell';
import { expect, onTestFinished, test, vi } from 'vitest';
import { staleTabReloadPrompt } from '@/lib/install-stale-tab-reload-prompt';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { installShellClients } from './shell-data';
import { installCloudStaleBuildPrompt } from './stale-build-prompt';

const PAGE_BUILD = 'a'.repeat(40);

test.each([
  { served: 'b'.repeat(40), asks: true, when: 'already ran another build when the page loaded' },
  { served: PAGE_BUILD, asks: false, when: 'still runs the build of the page' },
])(
  'an answer the page cannot read, from a server that $when, asks for a reload: $asks',
  async ({ served, asks }) => {
    const stamp = document.createElement('meta');
    stamp.name = CLOUD_WEB_BUILD_META_NAME;
    stamp.content = PAGE_BUILD;
    document.head.append(stamp);
    const bodyRead = vi.spyOn(Response.prototype, 'json');
    vi.stubGlobal('fetch', async () =>
      Response.json({ buildSha: served, minAppVersion: null, appMajor: null }),
    );
    onTestFinished(() => {
      staleTabReloadPrompt.getSnapshot()?.onDismiss();
      vi.unstubAllGlobals();
      bodyRead.mockRestore();
      stamp.remove();
    });
    const releaseRead = async (nth: number) => {
      await expect.poll(() => bodyRead.mock.settledResults[nth - 1]?.type).toBe('fulfilled');
      await new Promise((done) => setTimeout(done, 0));
    };
    installShellClients();
    installCloudStaleBuildPrompt();
    await releaseRead(1);
    expect(staleTabReloadPrompt.getSnapshot()).toBeNull();

    warnUnreadablePublicApiResponse('check', 'brains.search', 200, []);

    await releaseRead(2);
    expect(staleTabReloadPrompt.getSnapshot() !== null).toBe(asks);
  },
);
