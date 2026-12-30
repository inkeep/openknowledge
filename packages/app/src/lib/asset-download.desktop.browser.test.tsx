import type { SaveFileRequest, SaveFileResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { loneFileDigest, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { BRAIN_ID_QUERY_PARAM } from '@inkeep/openknowledge-core/public-api';
import { screen } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { fileDownloadHref, triggerDownload } from './asset-download';
import { enterBrain, enterLoneFile, switchBrainScope } from './brain-scope';
import {
  DESKTOP_CLOUD_PATH_DOWNLOAD,
  installDesktopCloudHost,
} from './desktop-cloud-host.test-helper';

const LOCAL_SERVER = 'http://127.0.0.1:54321';

function showToasts(): void {
  renderWithI18n(<BaseToaster />);
}

function showCloudBrain() {
  const host = installDesktopCloudHost({ bound: false });
  onTestFinished(() => host.uninstall());
  showToasts();
  return host;
}

function recordSaves(answer: SaveFileResult) {
  const saves: SaveFileRequest[] = [];
  const opened: string[] = [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      shell: {
        saveFile: async (request: SaveFileRequest) => {
          saves.push(request);
          return answer;
        },
        openExternal: async (url: string) => {
          opened.push(url);
        },
      },
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'okDesktop');
    switchBrainScope({ brainPath: null });
  });
  showToasts();
  return { saves, opened };
}

function showLocalBrain(answer: SaveFileResult) {
  const recorded = recordSaves(answer);
  enterBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d') ??
        expect.unreachable('the brain id parses'),
    },
    server: LOCAL_SERVER,
  });
  return recorded;
}

describe('Download file in a desktop window showing a Cloud brain', () => {
  test('asks main to save the brain file under its name, and says so once it is saved', async () => {
    const host = showCloudBrain();

    triggerDownload(fileDownloadHref('/exports/Q3 deck.zip'), 'Q3 deck.zip', 'exports/Q3 deck.zip');

    expect(await screen.findByRole('heading', { name: 'Downloaded Q3 deck.zip' })).toBeTruthy();
    expect(host.downloads).toEqual([
      { name: 'Q3 deck.zip', source: { host: 'cloud', path: 'exports/Q3 deck.zip' } },
    ]);
  });

  test('an absolute download link keeps its query and fragment', () => {
    showCloudBrain();
    const href = `${DESKTOP_CLOUD_PATH_DOWNLOAD}?path=exports%2Fdeck.zip#part=2`;
    expect(fileDownloadHref(href)).toBe(href);
  });

  test('download links outside the brain keep their original spelling', () => {
    showCloudBrain();
    const external = [
      'https://other.example/photo.png',
      '//other.example/photo.png',
      '/\\other.example/photo.png',
      '/\t/other.example/photo.png',
    ];
    expect(external.map(fileDownloadHref)).toEqual(external);
  });

  test('a version download names the file and the version, not an address', async () => {
    const host = showCloudBrain();

    triggerDownload('https://content.example/v1/link', 'plan.zip', 'team/plan.zip', 'v7');

    await expect
      .poll(() => host.downloads)
      .toEqual([
        { name: 'plan.zip', source: { host: 'cloud', path: 'team/plan.zip', version: 'v7' } },
      ]);
  });

  test.each([
    ['source-not-found', 'This file could not be found.'],
    ['offline', 'You appear to be offline. Check your connection and try again.'],
    ['cloud-unreachable', "Couldn't reach the cloud. Check your connection, then try again."],
    [
      'cloud-unavailable',
      "The cloud service isn't available right now. Try again in a few minutes.",
    ],
    ['access-refused', 'Access was refused. Check your sign-in and brain permissions.'],
    [
      'brain-unavailable',
      'Your access was removed or this brain is no longer available. Ask a workspace administrator if you think this is a mistake.',
    ],
    ['busy', 'Too many requests are running right now. Try again in a moment.'],
    ['link-refused', 'The cloud refused the download link. Try again.'],
    ['interrupted', 'The download was interrupted. Try again.'],
  ] as const)('the download failure notice explains %s', async (reason, description) => {
    const host = showCloudBrain();
    host.answerDownload({ status: 'failed', reason });

    triggerDownload(fileDownloadHref('/exports/budget.csv'), 'budget.csv', 'exports/budget.csv');

    expect(
      await screen.findByRole('dialog', { name: "Couldn't download budget.csv", description }),
    ).toBeVisible();
  });

  test('a cancelled dialog shows nothing, and a failed or unanswered save says it could not download', async () => {
    const host = showCloudBrain();

    host.answerDownload({ status: 'cancelled' });
    triggerDownload(fileDownloadHref('/exports/a.zip'), 'a.zip', 'exports/a.zip');
    host.answerDownload({ status: 'failed' });
    triggerDownload(fileDownloadHref('/exports/b.zip'), 'b.zip', 'exports/b.zip');
    host.answerDownload(new Error('the main process went away'));
    triggerDownload(fileDownloadHref('/exports/c.zip'), 'c.zip', 'exports/c.zip');

    await Promise.all(
      ['b.zip', 'c.zip'].map((name) =>
        screen.findByRole('dialog', { name: `Couldn't download ${name}`, description: '' }),
      ),
    );
    expect(screen.queryByText(/a\.zip/)).toBeNull();
    expect(host.downloads).toHaveLength(3);
  });
});

describe('Download file in a desktop window showing a brain on this computer', () => {
  test("asks main to save the file at its address on the brain's own server", async () => {
    const local = showLocalBrain({ status: 'saved' });

    triggerDownload(fileDownloadHref('/docs/report.docx'), 'report.docx', 'docs/report.docx');

    expect(await screen.findByRole('heading', { name: 'Downloaded report.docx' })).toBeTruthy();
    expect(local.saves).toEqual([
      {
        name: 'report.docx',
        source: {
          host: 'device',
          address: `${LOCAL_SERVER}/docs/report.docx?${BRAIN_ID_QUERY_PARAM}=9b2d3c4e-5f60-4a7b-8c9d-0e1f2a3b4c5d`,
        },
      },
    ]);
  });

  test('a file whose address is outside the brain opens in the system browser and is not saved', () => {
    const local = showLocalBrain({ status: 'saved' });

    triggerDownload(
      fileDownloadHref('https://files.example.com/brochure.zip'),
      'brochure.zip',
      null,
    );

    expect(local).toEqual({ saves: [], opened: ['https://files.example.com/brochure.zip'] });
  });

  test('a file whose address the system browser may not open says it could not download', async () => {
    const local = showLocalBrain({ status: 'saved' });

    triggerDownload(fileDownloadHref('javascript:void(0)'), 'report.zip', null);

    expect(
      await screen.findByRole('heading', { name: "Couldn't download report.zip" }),
    ).toBeTruthy();
    expect(local).toEqual({ saves: [], opened: [] });
  });
});

test("Download in a desktop window showing a single file asks main to save the picture at its address on that file's server", async () => {
  const lone = recordSaves({ status: 'saved' });
  const path = '/notes/note.md';
  enterLoneFile(
    { origin: LOCAL_SERVER, documentName: 'note', fileName: 'note.md', path },
    await loneFileDigest(path),
  );

  triggerDownload(fileDownloadHref('/docs/city%20map.png'), 'city map.png', 'docs/city map.png');

  expect(await screen.findByRole('heading', { name: 'Downloaded city map.png' })).toBeTruthy();
  expect(lone.saves).toEqual([
    {
      name: 'city map.png',
      source: { host: 'device', address: `${LOCAL_SERVER}/docs/city%20map.png` },
    },
  ]);
});
