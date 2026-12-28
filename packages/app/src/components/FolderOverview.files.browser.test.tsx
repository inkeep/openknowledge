import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { routeHref } from '@/lib/app-route';
import { holdDroppedUploadRow, resetArrivingAssetLinks } from '@/lib/arriving-asset-links';
import { hashFromAssetPath, hashFromDocOrArtifactName, hashFromFolderPath } from '@/lib/doc-hash';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { deviceBrainSettingsKey } from '@/settings/root/settings-root';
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

test('pages and folders whose names start with a dot are listed once hidden files are shown', async () => {
  listing.current = {
    pages: new Set(['.notes.md', 'Today.md']),
    folderPaths: new Set(['.github', 'Drafts']),
  };
  const { brain, queries, reader, Wrapper } = filesSettingsFixture();

  renderWithI18n(
    <Wrapper>
      <FolderOverview folderPath="" />
    </Wrapper>,
  );
  const names = () => screen.getAllByRole('link').map((link) => link.textContent);
  await waitFor(() => expect(queries.getQueryData(deviceBrainSettingsKey(brain))).toBeDefined());
  expect(names()).toEqual(['Drafts', 'Today']);
  await reader.change({ set: { 'files.showHidden': true } }, false);
  await act(() => queries.invalidateQueries({ queryKey: deviceBrainSettingsKey(brain) }));

  await screen.findByRole('link', { name: '.github' });
  expect(names()).toEqual(['.github', 'Drafts', '.notes', 'Today']);
});

test('a tool folder that holds only links lists them once hidden files are shown, and a broken one opens nothing', async () => {
  listing.current = {
    pages: new Set(['AGENTS.md']),
    folderPaths: new Set(['.claude', '.agents/skills']),
    links: new Map([
      ['.claude/CLAUDE.md', { target: '../AGENTS.md', targetKind: 'document', broken: false }],
      ['.claude/commands', { target: '../fdp.\u202egone', targetKind: 'unknown', broken: true }],
      ['.claude/skills', { target: '../.agents/skills', targetKind: 'folder', broken: false }],
    ]),
  };
  const { brain, queries, reader, Wrapper } = filesSettingsFixture();

  renderWithI18n(
    <Wrapper>
      <FolderOverview folderPath=".claude" />
    </Wrapper>,
  );
  await waitFor(() => expect(queries.getQueryData(deviceBrainSettingsKey(brain))).toBeDefined());
  expect(screen.getByText('This folder is empty.')).toBeVisible();
  await reader.change({ set: { 'files.showHidden': true } }, false);
  await act(() => queries.invalidateQueries({ queryKey: deviceBrainSettingsKey(brain) }));

  const folder = await screen.findByRole('link', { name: 'skills Symlink to ../.agents/skills' });
  expect(folder.getAttribute('href')).toBe(routeHref(hashFromFolderPath('.agents/skills')));
  const page = screen.getByRole('link', { name: 'CLAUDE.md Symlink to ../AGENTS.md' });
  expect(page.getAttribute('href')).toBe(routeHref(hashFromDocOrArtifactName('AGENTS.md')));
  const broken = `Broken symlink to ${escapeNameForDisplay('../fdp.\u202egone')}`;
  expect(broken).not.toContain('\u202e');
  expect(screen.getByRole('cell', { name: `commands ${broken}` })).toBeVisible();
  expect(screen.getByTitle(broken)).toBeVisible();
  expect(screen.getAllByRole('link')).toEqual([folder, page]);
});

test('Name counts numbers like Files and respects its name order setting', async () => {
  const names = ['Week 10', 'Week', '10', 'Week 2', '2', 'apple', 'Zebra', 'école', 'east'];
  listing.current = { pages: new Set(names.map((name) => `${name}.md`)) };
  const { brain, queries, reader, Wrapper } = filesSettingsFixture();
  renderWithI18n(
    <Wrapper>
      <FolderOverview folderPath="" />
    </Wrapper>,
  );
  const rows = () => screen.getAllByRole('link').map((link) => link.textContent);
  await waitFor(() => expect(queries.getQueryData(deviceBrainSettingsKey(brain))).toBeDefined());
  const natural = ['2', '10', 'apple', 'east', 'école', 'Week 2', 'Week 10', 'Week', 'Zebra'];
  expect(rows()).toEqual(natural);
  await userEvent.click(screen.getByRole('button', { name: 'Name' }));
  expect(rows()).toEqual(natural.toReversed());
  await userEvent.click(screen.getByRole('button', { name: 'Name' }));
  await reader.change({ set: { 'files.nameOrder': 'unicode' } }, false);
  await act(() => queries.invalidateQueries({ queryKey: deviceBrainSettingsKey(brain) }));
  await waitFor(() =>
    expect(rows()).toEqual([
      '10',
      '2',
      'Week 10',
      'Week 2',
      'Week',
      'Zebra',
      'apple',
      'east',
      'école',
    ]),
  );
});
