import { fireEvent, screen, waitFor } from '@testing-library/react';
import { Fragment } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { commands } from 'vitest/browser';
import type { AssetVersion } from '@/editor/components/asset-upload-view';
import type { ImageTargetExistence } from '@/editor/components/image-target-existence';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { LoadingImage } from './loading-image';
import { PaneCard } from './pane-card';

const PIXEL_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PIXEL = `data:image/png;base64,${PIXEL_BASE64}`;

test('hands off to a decoded srcset candidate even without a primary source', async () => {
  const settled = Promise.withResolvers<void>();
  renderWithI18n(
    <LoadingImage alt="Fallback" srcSet={`${PIXEL} 1x`} onSettled={settled.resolve} />,
  );
  await settled.promise;
  expect(screen.getByAltText('Fallback')).toHaveProperty('naturalWidth', 1);
});

test('hands off a picture that the file list knows only after it is first drawn', async () => {
  await commands.servePathBytes({
    pathname: '/assets/new.png',
    contentType: 'image/png',
    body: { base64: PIXEL_BASE64 },
  });
  onTestFinished(() => commands.stopServingPathBytes());
  const settled = Promise.withResolvers<void>();
  const picture = (targetExistence: ImageTargetExistence) => (
    <LoadingImage
      src="/assets/new.png"
      loading="lazy"
      alt="New"
      targetExistence={targetExistence}
      onSettled={settled.resolve}
    />
  );
  const { rerender } = renderWithI18n(picture('missing'));

  rerender(picture('exists'));

  await settled.promise;
  expect(screen.getByAltText('New')).toHaveProperty('naturalWidth', 1);
});

test('hands off to the error message when the request for the picture fails', async () => {
  await commands.servePathBytes({
    pathname: '/assets/refused.png',
    contentType: 'text/plain',
    body: 'gone',
    status: 404,
  });
  onTestFinished(() => commands.stopServingPathBytes());
  const settled = Promise.withResolvers<void>();
  renderWithI18n(
    <LoadingImage
      src="/assets/refused.png"
      loading="lazy"
      alt="Refused"
      onSettled={settled.resolve}
    />,
  );

  await settled.promise;
  expect(await screen.findByText("Image couldn't be displayed")).toBeVisible();
});

function renderInColumn(width: number, height: number): { column: HTMLElement; slot: HTMLElement } {
  renderWithI18n(
    <div data-testid="column" style={{ width: '755px' }}>
      <LoadingImage src={PIXEL} alt="" width={width} height={height} />
    </div>,
  );
  return { column: screen.getByTestId('column'), slot: screen.getByTestId('image-slot') };
}

describe('an image with both width and height set', () => {
  test('wider than its column shrinks to the column and keeps its proportions', () => {
    const { column, slot } = renderInColumn(1133, 567);

    const box = slot.getBoundingClientRect();
    expect(box.width).toBe(755);
    expect(box.height).toBeCloseTo((755 * 567) / 1133, 0);
    expect(column.scrollWidth).toBe(column.clientWidth);
  });

  test('narrower than its column keeps the width it was given', () => {
    const { slot } = renderInColumn(300, 600);

    const box = slot.getBoundingClientRect();
    expect(box.width).toBe(300);
    expect(box.height).toBe(600);
  });

  test('inside a checklist item, also shrinks to the column', () => {
    renderWithI18n(
      <div className="ProseMirror" data-testid="column" style={{ width: '755px' }}>
        <ul>
          <li data-type="taskItem">
            <label aria-label="Done">
              <input type="checkbox" />
            </label>
            <div>
              <p>
                <LoadingImage src={PIXEL} alt="" width={1133} height={567} />
              </p>
            </div>
          </li>
        </ul>
      </div>,
    );
    const column = screen.getByTestId('column');
    const slot = screen.getByTestId('image-slot');

    expect(slot.getBoundingClientRect().right).toBeLessThanOrEqual(
      column.getBoundingClientRect().right,
    );
    expect(column.scrollWidth).toBe(column.clientWidth);
  });

  test('in a page, shows whole and leaves the text around it where it was while it loads', async () => {
    const pageWith = (image: { src?: string; awaitingSource?: boolean }) => (
      <div className="ProseMirror">
        {[80, 20].map((size) => (
          <Fragment key={size}>
            <div className="jsx-component-wrapper" data-component-type="img" data-align="center">
              <LoadingImage {...image} alt={`On its own, ${size}`} width={size} height={size} />
            </div>
            <p>
              Before{' '}
              <LoadingImage {...image} alt={`In a line, ${size}`} width={size} height={size} />
            </p>
          </Fragment>
        ))}
        <p>Below</p>
      </div>
    );
    const below = () => screen.getByText('Below').getBoundingClientRect().top;
    const { rerender } = renderWithI18n(pageWith({ awaitingSource: true }));
    expect(screen.getAllByRole('status', { name: 'Loading image' })).toHaveLength(4);
    await document.fonts.ready;
    const belowWhileLoading = below();

    rerender(pageWith({ src: PIXEL }));
    await waitFor(() => expect(screen.queryAllByRole('status')).toHaveLength(0));

    for (const alt of ['On its own, 80', 'In a line, 80', 'On its own, 20', 'In a line, 20']) {
      const image = screen.getByAltText(alt);
      const { top, bottom } = image.getBoundingClientRect();
      const frame = image.closest('[data-testid="image-slot"]')?.getBoundingClientRect();
      expect({ alt, top, bottom }).toEqual({ alt, top: frame?.top, bottom: frame?.bottom });
    }
    expect(below()).toBe(belowWhileLoading);
  });
});

test('a picture asked for before the list was in is asked for once more when its failure comes after the list', async () => {
  await commands.servePathBytes({
    pathname: '/assets/restored.png',
    contentType: 'image/png',
    body: { pending: true },
  });
  onTestFinished(() => commands.stopServingPathBytes());
  const picture = (version: AssetVersion) => (
    <LoadingImage src="/assets/restored.png" alt="Restored" version={version} />
  );
  const { rerender } = renderWithI18n(
    picture({ kind: 'known', version: 'v1', saved: 'awaiting-listing' }),
  );
  const asked = screen.getByAltText('Restored');
  rerender(picture({ kind: 'known', version: 'v1' }));

  fireEvent.error(asked);
  const askedAgain = screen.getByAltText('Restored');
  expect(askedAgain).not.toBe(asked);
  expect(screen.getByRole('status', { name: 'Loading image' })).toBeTruthy();

  fireEvent.error(askedAgain);
  expect(screen.getByRole('img', { name: /couldn't be displayed: Restored/ })).toBeTruthy();
});

test('loads while only the lower part of its place is in view', async () => {
  await commands.servePathBytes({
    pathname: '/assets/pic.png',
    contentType: 'image/png',
    body: { base64: PIXEL_BASE64 },
  });
  onTestFinished(() => commands.stopServingPathBytes());
  const page = (src?: string) => (
    <PaneCard pane="editor">
      <div
        data-testid="page"
        className="ProseMirror overflow-y-auto"
        style={{ width: 504, height: 200 }}
      >
        <LoadingImage src={src} awaitingSource={src === undefined} loading="lazy" alt="Map" />
        <div style={{ height: 600 }} />
      </div>
    </PaneCard>
  );
  const { rerender } = renderWithI18n(page());
  screen.getByTestId('page').scrollTop = 40;

  rerender(page('/assets/pic.png'));

  await expect.poll(() => screen.queryByRole('status', { name: 'Loading image' })).toBeNull();
  expect(screen.getByRole('img', { name: 'Map' }).getBoundingClientRect().width).toBe(1);
});

test('shows an error for an image with no source', async () => {
  renderWithI18n(<LoadingImage src={undefined} alt="empty" />);

  await waitFor(() =>
    expect(screen.getByTestId('image-slot')).toHaveAttribute(
      'data-image-error-kind',
      'undisplayable',
    ),
  );
});

describe('an image requested under its content version', () => {
  const known = (version: string): AssetVersion => ({ kind: 'known', version });
  const image = () => screen.getByTestId('image-slot').querySelector('img');
  const skeleton = () => screen.queryByTestId('image-loading-skeleton');

  test('that is gone names the file as the person knows it, without the version', () => {
    renderWithI18n(
      <LoadingImage
        src="/assets/ghost.png"
        version={known('ab12')}
        alt=""
        targetExistence="missing"
      />,
    );

    const placeholder = screen.getByRole('img', { name: 'Image not found: /assets/ghost.png' });
    expect(placeholder.textContent).toBe('Image not found/assets/ghost.png');
    expect(screen.getByTitle('/assets/ghost.png')).toBeTruthy();
  });

  test('waits on its loading state, and asks for nothing, until the version is known', () => {
    const { rerender } = renderWithI18n(
      <LoadingImage src="/assets/pic.png" version={{ kind: 'awaiting-listing' }} alt="" />,
    );
    expect(image()).toBeNull();
    expect(skeleton()).not.toBeNull();
    expect(screen.getByTestId('image-slot')).not.toHaveAttribute('data-image-error');

    rerender(<LoadingImage src="/assets/pic.png" version={known('ab12')} alt="" />);

    expect(image()?.getAttribute('src')).toBe('/assets/pic.png?v=ab12');
    expect(skeleton()).not.toBeNull();
  });

  test('stays on screen while a newer version of the file loads', async () => {
    await commands.servePathBytes({
      pathname: '/assets/pic.png',
      contentType: 'image/png',
      body: { base64: PIXEL_BASE64 },
    });
    onTestFinished(() => commands.stopServingPathBytes());
    const shown = () => {
      const img = image();
      return img !== null && !img.hidden && getComputedStyle(img).opacity === '1';
    };
    const { rerender } = renderWithI18n(
      <LoadingImage src="/assets/pic.png" version={known('1')} alt="" />,
    );
    await expect.poll(shown).toBe(true);
    const newer = new Promise((resolve) => image()?.addEventListener('load', resolve));

    rerender(<LoadingImage src="/assets/pic.png" version={known('2')} alt="" />);

    expect(image()?.getAttribute('src')).toBe('/assets/pic.png?v=2');
    expect({ shown: shown(), skeleton: skeleton() }).toEqual({ shown: true, skeleton: null });
    await newer;
    expect({ shown: shown(), skeleton: skeleton() }).toEqual({ shown: true, skeleton: null });
  });
});
