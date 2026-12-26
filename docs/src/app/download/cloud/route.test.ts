import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  CLOUD_DOWNLOAD_PAGE_PATH,
  CLOUD_DOWNLOAD_TARGETS,
  type CloudDownloadTargetId,
} from '@/lib/download-links';
import { captureServerEvent } from '@/lib/track';
import { GET } from './route';

vi.mock(import('@/lib/track'), async (original) => ({
  ...(await original()),
  captureServerEvent: vi.fn(),
  resolveDistinctId: () => 'visitor-9',
}));

const newestStable = (file: string) =>
  `https://github.com/inkeep/openknowledge/releases/latest/download/${file}`;

const setupSeenToOpen = (arch: string) =>
  expect.stringMatching(
    new RegExp(`/releases/download/v\\d+\\.\\d+\\.\\d+/OpenKnowledge-Setup-${arch}\\.exe$`),
  );

const STABLE_BUILDS: Record<CloudDownloadTargetId, unknown> = {
  'macos-arm64': newestStable('OpenKnowledge-arm64.dmg'),
  'windows-x64': setupSeenToOpen('x64'),
  'windows-arm64': setupSeenToOpen('arm64'),
  'linux-deb-x64': newestStable('OpenKnowledge-amd64.deb'),
  'linux-deb-arm64': newestStable('OpenKnowledge-arm64.deb'),
  'linux-rpm-x64': newestStable('OpenKnowledge-x86_64.rpm'),
  'linux-rpm-arm64': newestStable('OpenKnowledge-aarch64.rpm'),
};

const MAC_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

function call(query: string, headers: Record<string, string> = {}): Response {
  return GET(new Request(`https://openknowledge.com/download/cloud?${query}`, { headers }));
}

beforeEach(() => {
  vi.mocked(captureServerEvent).mockClear();
});

describe('GET /download/cloud', () => {
  test.each(CLOUD_DOWNLOAD_TARGETS)(
    'serves the Stable $id build to a link that names it, and counts it with where the click came from',
    ({ id, os, arch, format }) => {
      const res = call(
        `utm_content=cloud-beta-download-page&os=${os}&arch=${arch}&format=${format}`,
        { referer: 'https://openknowledge.com/cloud-beta/download' },
      );
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toEqual(STABLE_BUILDS[id]);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(captureServerEvent).toHaveBeenCalledExactlyOnceWith({
        event: 'dmg_downloaded',
        distinctId: 'visitor-9',
        properties: expect.objectContaining({
          channel: 'stable',
          os,
          arch,
          format,
          utm_content: 'cloud-beta-download-page',
          referrer: 'openknowledge.com',
        }),
      });
    },
  );

  test('serves the default build to a link that names only a system', () => {
    expect(call('os=windows').headers.get('location')).toEqual(STABLE_BUILDS['windows-x64']);
  });

  test('a prefetch still redirects but is NOT counted', () => {
    const res = call('os=macos', { 'sec-purpose': 'prefetch' });
    expect(res.headers.get('location')).toBe(STABLE_BUILDS['macos-arm64']);
    expect(captureServerEvent).not.toHaveBeenCalled();
  });

  test.each([
    ['names no system, as the one in the older Cloud app', ''],
    ['asks for a Mac app that does not exist', 'os=macos&arch=x64&format=dmg&'],
    ['asks for an unknown system', 'os=solaris&'],
  ])(
    'leads a Mac browser whose link %s to the picker page and counts no download',
    (_label, query) => {
      const res = call(`${query}utm_content=cloud-beta-welcome`, { 'user-agent': MAC_SAFARI });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(
        `${CLOUD_DOWNLOAD_PAGE_PATH}?utm_content=cloud-beta-welcome`,
      );
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(captureServerEvent).not.toHaveBeenCalled();
    },
  );

  test('leaves an unsafe utm_content value out of the picker page address', () => {
    const res = call('utm_content=https://evil.example/%0d%0a');
    expect(res.headers.get('location')).toBe(CLOUD_DOWNLOAD_PAGE_PATH);
  });
});
