import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core';
import { SKILL_FILE_ASSET_EXT, TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { BoardSrcPicker } from './BoardSrcPicker';
import { SrcAutocomplete } from './SrcAutocomplete';
import { WikiEmbedTargetPicker } from './WikiEmbedTargetPicker';

const { stubAssetPaths, stubAssetClasses, pageList } = vi.hoisted(() => {
  const paths = new Set<string>();
  const classes = new Map<string, string>();
  return { stubAssetPaths: paths, stubAssetClasses: classes, pageList: { value: null as unknown } };
});

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageList.value,
  useOptionalPageList: () => pageList.value,
}));

beforeEach(() => {
  stubAssetPaths.clear();
  stubAssetClasses.clear();
  pageList.value = pageListDouble({ assetPaths: stubAssetPaths, assetClasses: stubAssetClasses });
});

afterEach(() => {
  cleanup();
});

async function openPicker(onChange: (value: string) => void = () => {}, onSubmit?: () => void) {
  renderWithI18n(
    <SrcAutocomplete
      id="prop-src"
      value=""
      onChange={onChange}
      onSubmit={onSubmit}
      accept={ALLOWED_IMAGE_MIME_TYPES}
    />,
  );
  await userEvent.click(screen.getByRole('combobox'));
  expect(document.activeElement).toBe(screen.getByRole('combobox'));
}

test('image accept leaves out an SVG the cloud stored without an image type, as the viewer does', async () => {
  stubAssetPaths.add('assets/icon.svg');
  stubAssetPaths.add('skills/demo/logo.svg');
  stubAssetPaths.add('notes/drawing.svg');
  stubAssetPaths.add('skills/demo/logo.png');
  stubAssetClasses.set('assets/icon.svg', 'svg');
  stubAssetClasses.set('skills/demo/logo.svg', SKILL_FILE_ASSET_EXT);
  stubAssetClasses.set('notes/drawing.svg', TEXT_ASSET_CLASS);
  stubAssetClasses.set('skills/demo/logo.png', SKILL_FILE_ASSET_EXT);

  await openPicker();

  await waitFor(() => expect(screen.queryAllByRole('option').length).toBeGreaterThan(0));
  const labels = screen.getAllByRole('option').map((option) => option.textContent ?? '');
  expect(labels.some((text) => text.includes('assets/icon.svg'))).toBe(true);
  expect(labels.some((text) => text.includes('skills/demo/logo.png'))).toBe(true);
  expect(labels.some((text) => text.includes('skills/demo/logo.svg'))).toBe(false);
  expect(labels.some((text) => text.includes('notes/drawing.svg'))).toBe(false);
});

test('picking a file whose name holds # or ? writes the src that names that file', async () => {
  stubAssetPaths.add('media/take #2?.png');
  stubAssetClasses.set('media/take #2?.png', 'png');
  const onChange = vi.fn<(value: string) => void>();

  await openPicker(onChange);
  await userEvent.click(await screen.findByRole('option', { name: /take #2\?\.png/ }));

  expect(onChange).toHaveBeenLastCalledWith('/media/take %232%3F.png');
});

describe('SrcAutocomplete — open behavior', () => {
  test('click with zero matching assets → popover stays closed (no chrome flash)', async () => {
    stubAssetPaths.add('docs/handbook.pdf');

    await openPicker();

    expect(screen.getByRole('combobox').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  test('descriptor accept filters assets before display (image accept → no mp4 in list)', async () => {
    stubAssetPaths.add('assets/photo.png');
    stubAssetPaths.add('assets/clip.mp4');

    await openPicker();

    const labels = (await screen.findAllByRole('option')).map((b) => b.textContent ?? '');
    expect(labels.some((t) => t.includes('photo.png'))).toBe(true);
    expect(labels.some((t) => t.includes('clip.mp4'))).toBe(false);
  });
});

describe('SrcAutocomplete — selection contract', () => {
  test('clicking a suggestion emits onChange with leading-slash server-absolute path', async () => {
    stubAssetPaths.add('assets/photo.png');
    const onChange = vi.fn((_v: string) => {});

    await openPicker(onChange);

    await userEvent.click(await screen.findByRole('option', { name: /photo\.png/ }));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/assets/photo.png');
  });

  test('typing then Enter on the highlighted item emits onChange with the path', async () => {
    stubAssetPaths.add('assets/photo.png');
    stubAssetPaths.add('assets/banner.png');
    const onChange = vi.fn((_v: string) => {});
    renderWithI18n(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={onChange}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/assets/banner.png');
  });
});

test('a typed web address is kept, though the brain has a file of that name', async () => {
  stubAssetPaths.add('assets/photo.png');
  const onChange = vi.fn((_v: string) => {});
  await openPicker(onChange);
  await waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(1));
  await userEvent.keyboard('https://example.com/photo.png{Enter}');
  expect(onChange.mock.calls).toEqual([['https://example.com/photo.png']]);
});

test.each([
  { of: 'a picture', Picker: SrcAutocomplete },
  { of: 'a board', Picker: BoardSrcPicker },
])('words typed to search are not saved as the address of $of', async ({ Picker }) => {
  const onChange = vi.fn((_v: string) => {});
  renderWithI18n(
    <Picker id="prop-src" value="/kept" onChange={onChange} accept={ALLOWED_IMAGE_MIME_TYPES} />,
  );
  await userEvent.fill(screen.getByRole('combobox'), 'holiday photo');
  await userEvent.tab();
  await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('/kept'));
  expect(onChange).not.toHaveBeenCalled();
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');

test('initials pick a picture by name while preserving its path', async () => {
  stubAssetPaths.add('assets/banner.png');
  stubAssetPaths.add('photos/lake-in-winter.png');
  const onChange = vi.fn<(value: string) => void>();
  await openPicker(onChange);
  const input = page.getByRole('combobox');
  await input.fill('liw');
  await expect.element(page.getByRole('option').first()).toMatchTextContent('lake-in-winter.png');
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(onChange.mock.calls).toEqual([['/photos/lake-in-winter.png']]);
});

test('the wiki image picker accepts the same file initials', async () => {
  stubAssetPaths.add('photos/lake-in-winter.png');
  const onChange = vi.fn<(value: string) => void>();
  renderWithI18n(
    <WikiEmbedTargetPicker id="image" value="" fileKind="image" onChange={onChange} />,
  );
  const field = page.getByRole('combobox');
  await field.fill('lake');
  const file = page.getByRole('option', { name: /lake-in-winter/ });
  await expect.element(file).toBeVisible();
  await field.fill('liw');
  await expect.element(field).toHaveValue('liw');
  expect(file.query()).not.toBeNull();
  await userEvent.keyboard('{Enter}');
  expect(onChange).toHaveBeenLastCalledWith('photos/lake-in-winter.png');
});

test('typing a hyphen keeps every matching picture available', async () => {
  for (let i = 0; i < 9; i++) stubAssetPaths.add(`photos/sunset-${i}.png`);
  stubAssetPaths.add('photos/sunset-west.png');
  const onChange = vi.fn<(value: string) => void>();
  await openPicker(onChange);
  const input = page.getByRole('combobox');
  const west = page.getByRole('option', { name: /sunset-west/ });
  await input.fill('sunset');
  await expect.element(west).toBeVisible();
  await input.fill('sunset-');
  await expect.element(input).toHaveValue('sunset-');
  expect(screen.getAllByRole('option')).toHaveLength(10);
  await west.click();
  expect(onChange).toHaveBeenLastCalledWith('/photos/sunset-west.png');
});
