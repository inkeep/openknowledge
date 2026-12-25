import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { routeHref } from '@/lib/app-route';
import { holdDroppedUploadRow, resetArrivingAssetLinks } from '@/lib/arriving-asset-links';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const FOLDER = 'Customer notes.assets';
const listing = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(listing.current),
}));
vi.mock('@/components/NewItemDialog', () => ({ NewItemDialog: () => null }));

const { FolderOverview } = await import('./FolderOverview');

afterEach(() => {
  cleanup();
  resetArrivingAssetLinks();
  listing.current = {};
});

function fileLink(name: string) {
  return screen.getByRole('link', { name: new RegExp(`^${name}`) });
}

test("a page's .assets folder lists the files in it, and each one opens the file", () => {
  listing.current = {
    pages: new Set(['Customer notes.md']),
    folderPaths: new Set([FOLDER]),
    assetPaths: new Set([`${FOLDER}/metrics.csv`, `${FOLDER}/shot.png`, 'elsewhere/other.png']),
    filePaths: new Set([`${FOLDER}/run.sh`]),
    assetModified: new Map([[`${FOLDER}/metrics.csv`, new Date(2024, 2, 5, 12).toISOString()]]),
  };

  renderWithI18n(<FolderOverview folderPath={FOLDER} />);

  expect(screen.queryByText('This folder is empty.')).toBeNull();
  expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
    'metrics.csv',
    'run.sh',
    'shot.png',
  ]);
  expect(fileLink('metrics.csv').getAttribute('href')).toBe(
    routeHref(hashFromAssetPath(`${FOLDER}/metrics.csv`)),
  );
  expect(screen.getByRole('cell', { name: 'Mar 5, 2024' })).toBeVisible();
});

test('a file still uploading into the folder is listed as uploading until it lands', () => {
  listing.current = { folderPaths: new Set([FOLDER]) };
  const upload = holdDroppedUploadRow(`${FOLDER}/metrics.csv`);

  renderWithI18n(<FolderOverview folderPath={FOLDER} />);

  expect(screen.queryByText('This folder is empty.')).toBeNull();
  expect(fileLink('metrics.csv').textContent).toBe('metrics.csvUploading');

  listing.current = {
    folderPaths: new Set([FOLDER]),
    assetPaths: new Set([`${FOLDER}/metrics.csv`]),
  };
  act(() => upload.release());

  expect(fileLink('metrics.csv').textContent).toBe('metrics.csv');
});

test('a folder with nothing in it still says it is empty', () => {
  listing.current = { folderPaths: new Set([FOLDER]) };

  renderWithI18n(<FolderOverview folderPath={FOLDER} />);

  expect(screen.getByText('This folder is empty.')).toBeVisible();
});
