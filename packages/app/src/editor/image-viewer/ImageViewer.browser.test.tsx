import { act } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { waitForToastRemovals } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { ImageViewer } from './ImageViewer';
import { type PageImages, pageFrom, type ViewerImage } from './page-images';

const LOAD_BUDGET = { timeout: 15_000 };

function picture(width: number, height: number, color: string): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d canvas context');
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return canvas.toDataURL('image/png');
}

function viewerImage(
  name: string,
  alt: string,
  title = '',
  src = picture(1600, 900, '#3b82f6'),
): ViewerImage {
  return {
    element: document.createElement('img'),
    src,
    alt,
    caption: alt || title,
    name,
    authoredSrc: `/assets/${name}`,
    assetPath: `assets/${name}`,
    crossOrigin: undefined,
    referrerPolicy: undefined,
  };
}

const THREE = [
  viewerImage('first.png', 'The share page'),
  viewerImage('second.png', '', 'Only a title', picture(600, 1200, '#16a34a')),
  viewerImage('third.png', ''),
];

function Viewer({ images, start = 0 }: { images: readonly ViewerImage[]; start?: number }) {
  const [pages, setPages] = useState<PageImages>({ images, index: start });
  const [open, setOpen] = useState(true);
  return (
    <>
      <output data-testid="viewer-state">{open ? 'open' : 'closed'}</output>
      <ImageViewer
        images={pages.images}
        index={pages.index}
        open={open}
        onPage={(intent) => {
          const next = pageFrom(pages, intent);
          if (next.index === pages.index) return false;
          setPages(next);
          return true;
        }}
        onOpenChange={setOpen}
        onClosed={() => {}}
      />
    </>
  );
}

function viewerNamed(name: string) {
  return page.getByRole('dialog', { name });
}

async function focusInViewer(): Promise<void> {
  await expect
    .poll(() => document.activeElement?.closest('[data-image-viewer-dialog]') ?? null, LOAD_BUDGET)
    .not.toBeNull();
}

async function openViewer(images: readonly ViewerImage[], name: string): Promise<void> {
  renderWithI18n(<Viewer images={images} />);
  await expect.element(viewerNamed(name)).toBeVisible();
  await focusInViewer();
}

async function shownPicture(alt: string): Promise<HTMLImageElement> {
  return vi.waitFor(() => {
    const element = document.querySelector<HTMLImageElement>(
      `[data-image-viewer-stage] img[alt="${alt}"]`,
    );
    if (!(element?.complete && element.naturalWidth > 0)) {
      throw new Error(`the picture ${alt} has not loaded`);
    }
    return element;
  }, LOAD_BUDGET);
}

async function setWindowSize(width: number, height: number): Promise<void> {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, height);
}

async function emulatePhone(): Promise<void> {
  await setWindowSize(390, 844);
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
}

function pageButtons(): Element[] {
  const buttons = [...document.querySelectorAll('[data-image-viewer-page]')];
  expect(buttons).toHaveLength(2);
  return buttons;
}

function pageButtonBoxes(): DOMRect[] {
  return pageButtons().map((button) => button.getBoundingClientRect());
}

function reachable(element: Element): boolean {
  const box = element.getBoundingClientRect();
  const y = box.top + box.height / 2;
  return [box.left + 2, box.left + box.width / 2, box.right - 2].every((x) =>
    element.contains(document.elementFromPoint(x, y)),
  );
}

describe('the image viewer', () => {
  test('pages through the images with the arrow keys, Home and End, and stops at either end', async () => {
    await openViewer(THREE, 'first.png');
    await expect.element(page.getByText('Image 1 of 3')).toBeInTheDocument();

    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(viewerNamed('first.png')).toBeVisible();

    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('second.png')).toBeVisible();
    await expect.element(page.getByText('Image 2 of 3')).toBeInTheDocument();

    await userEvent.keyboard('{End}');
    await expect.element(viewerNamed('third.png')).toBeVisible();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('third.png')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Next image' })).toBeDisabled();

    await userEvent.keyboard('{Home}');
    await expect.element(viewerNamed('first.png')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Previous image' })).toBeDisabled();
  });

  test('the side buttons page in both directions, including a press near their top edge', async () => {
    await setWindowSize(1024, 768);
    await openViewer(THREE, 'first.png');

    await page.getByRole('button', { name: 'Next image' }).click({ position: { x: 18, y: 3 } });
    await expect.element(viewerNamed('second.png')).toBeVisible();
    await page.getByRole('button', { name: 'Previous image' }).click();
    await expect.element(viewerNamed('first.png')).toBeVisible();
  });

  test('keeps the keyboard in the viewer when a side button takes it to an end, where that button disables', async () => {
    await openViewer(THREE, 'first.png');

    await page.getByRole('button', { name: 'Next image' }).click();
    await expect.element(viewerNamed('second.png')).toBeVisible();
    await page.getByRole('button', { name: 'Next image' }).click();
    await expect.element(viewerNamed('third.png')).toBeVisible();
    await focusInViewer();

    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(viewerNamed('second.png')).toBeVisible();
  });

  test('captions an image with its alt text, else its title, and shows no caption when it has neither', async () => {
    await openViewer(THREE, 'first.png');
    await expect.element(viewerNamed('first.png')).toHaveAccessibleDescription('The share page');
    await expect.element(page.getByText('The share page')).toBeVisible();

    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('second.png')).toHaveAccessibleDescription('Only a title');

    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('third.png')).toBeVisible();
    expect(document.querySelector('[data-slot="dialog-description"]')).toBeNull();
  });

  test('Escape closes the viewer, and so does the close button', async () => {
    const first = renderWithI18n(<Viewer images={THREE} />);
    await expect.element(viewerNamed('first.png')).toBeVisible();
    await focusInViewer();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByTestId('viewer-state')).toHaveTextContent('closed');
    await expect.element(viewerNamed('first.png')).not.toBeInTheDocument();
    first.unmount();

    renderWithI18n(<Viewer images={THREE} />);
    await expect.element(viewerNamed('first.png')).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect.element(page.getByTestId('viewer-state')).toHaveTextContent('closed');
  });

  test('clicking the picture zooms in, clicking it again returns to fit, and a new picture opens at fit', async () => {
    await openViewer(THREE, 'first.png');
    const zoomOut = page.getByRole('button', { name: 'Zoom out' });
    const shown = await shownPicture('The share page');
    await expect.element(zoomOut).toBeDisabled();

    await userEvent.click(shown);
    await expect.element(zoomOut).toBeEnabled();
    expect(shown.style.transform).not.toContain('scale(1)');

    await userEvent.click(shown);
    await expect.element(zoomOut).toBeDisabled();

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.element(zoomOut).toBeEnabled();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('second.png')).toBeVisible();
    await expect.element(zoomOut).toBeDisabled();
  });

  test("a picture paged back to, or one sharing the next entry's address, opens at fit", async () => {
    const shared = picture(1600, 900, '#9333ea');
    await openViewer(
      [
        viewerImage('a.png', 'Picture A'),
        viewerImage('b.png', 'Picture B', '', shared),
        viewerImage('c.png', 'Picture C', '', shared),
      ],
      'a.png',
    );
    const zoomOut = page.getByRole('button', { name: 'Zoom out' });
    await shownPicture('Picture A');

    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.element(zoomOut).toBeEnabled();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('b.png')).toBeVisible();
    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(viewerNamed('a.png')).toBeVisible();
    await expect.element(zoomOut).toBeDisabled();

    await userEvent.keyboard('{ArrowRight}');
    await shownPicture('Picture B');
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.element(zoomOut).toBeEnabled();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(viewerNamed('c.png')).toBeVisible();
    await expect.element(zoomOut).toBeDisabled();
  });

  test('a zoomed picture pans with the arrow keys: up and down, and left and right with Shift, without paging', async () => {
    await openViewer(
      [viewerImage('tall.png', 'A tall picture', '', picture(1200, 2400, '#0891b2'))],
      'tall.png',
    );
    const shown = await shownPicture('A tall picture');
    await userEvent.click(shown);
    await expect.element(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled();
    await focusInViewer();

    const offset = () => {
      const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(shown.style.transform);
      if (!match) throw new Error(`no translate in ${shown.style.transform}`);
      return { x: Number(match[1]), y: Number(match[2]) };
    };
    const moved = async (keys: string) => {
      const before = offset();
      await userEvent.keyboard(keys);
      const after = offset();
      return { x: Math.sign(after.x - before.x), y: Math.sign(after.y - before.y) };
    };

    expect(await moved('{ArrowUp}')).toEqual({ x: 0, y: 1 });
    expect(await moved('{ArrowDown}')).toEqual({ x: 0, y: -1 });
    expect(await moved('{Shift>}{ArrowLeft}{/Shift}')).toEqual({ x: 1, y: 0 });
    expect(await moved('{Shift>}{ArrowRight}{/Shift}')).toEqual({ x: -1, y: 0 });
    await expect.element(viewerNamed('tall.png')).toBeVisible();
  });

  test('on a phone the paging buttons stand below the picture and its caption, and cover neither', async () => {
    await emulatePhone();
    const wide = picture(1600, 900, '#3b82f6');
    const screenShaped = picture(1170, 2532, '#16a34a');
    const threeLines =
      'A caption long enough to wrap: the garden path in early spring, seen from the kitchen window, with the first tulips open beside the gate';
    const images = [
      viewerImage('wide.png', 'A wide photo', '', wide),
      viewerImage('screen.png', 'A screenshot', '', screenShaped),
      viewerImage('wide-captioned.png', `${threeLines}.`, '', wide),
      viewerImage('screen-captioned.png', `${threeLines}!`, '', screenShaped),
    ];
    await openViewer(images, 'wide.png');

    for (const { name, alt } of images) {
      await expect.element(viewerNamed(name)).toBeVisible();
      const shown = await shownPicture(alt);
      const caption = page.getByText(alt, { exact: true }).element();
      if (alt.startsWith(threeLines)) {
        const lineHeight = Number.parseFloat(getComputedStyle(caption).lineHeight);
        expect(caption.getBoundingClientRect().height).toBeGreaterThanOrEqual(3 * lineHeight);
      }
      await expect
        .poll(
          () => {
            const boxes = pageButtonBoxes();
            const rowTop = Math.min(...boxes.map((box) => box.top));
            return {
              coversPicture: shown.getBoundingClientRect().bottom > rowTop,
              coversCaption: caption.getBoundingClientRect().bottom > rowTop,
              leavesScreen: boxes.some((box) => box.bottom > window.innerHeight),
            };
          },
          { message: name },
        )
        .toEqual({ coversPicture: false, coversCaption: false, leavesScreen: false });
      await userEvent.keyboard('{ArrowRight}');
    }
  });

  test('on a phone a tap on the arrow that is off at either end leaves the viewer open', async () => {
    await emulatePhone();
    await openViewer(THREE, 'first.png');

    for (const { end, off, back } of [
      { end: '{Home}', off: 'Previous image', back: '{ArrowRight}' },
      { end: '{End}', off: 'Next image', back: '{ArrowLeft}' },
    ]) {
      await userEvent.keyboard(end);
      const arrow = page.getByRole('button', { name: off });
      await expect.element(arrow).toBeDisabled();
      await tapElementCenter(arrow.element());
      await userEvent.keyboard(back);
      await expect.element(viewerNamed('second.png')).toBeVisible();
      await expect.element(page.getByTestId('viewer-state')).toHaveTextContent('open');
    }
  });

  test('on a phone the paging buttons stand above a notice for as long as it shows', async () => {
    await emulatePhone();
    renderWithI18n(<BaseToaster />);
    onTestFinished(async () => {
      await act(async () => toast.clearAll());
      await waitForToastRemovals();
    });
    await openViewer(THREE, 'first.png');
    await settleAnimations();
    const rowAtRest = pageButtonBoxes()[0].bottom;

    const notice = await act(async () =>
      toast.show({
        title: "Couldn't load account details.",
        tone: 'error',
        lifetime: { kind: 'until-cleared' },
        actions: { main: { kind: 'retry', onSelect: () => {} } },
      }),
    );
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect.element(retry).toBeVisible();
    await expect
      .poll(() => [...pageButtons(), retry.element()].map(reachable))
      .toEqual([true, true, true]);
    const shown = await shownPicture('The share page');
    expect(shown.getBoundingClientRect().bottom).toBeLessThan(pageButtonBoxes()[0].top);

    await act(async () => toast.clear(notice));
    await expect.poll(() => pageButtonBoxes()[0].bottom).toBe(rowAtRest);
  });

  test('on a phone a tall picture zoomed one step pans to its top edge, and to its bottom edge above the paging buttons', async () => {
    await emulatePhone();
    await openViewer(
      [
        viewerImage('tall.png', '', '', picture(720, 1000, '#0891b2')),
        viewerImage('other.png', 'Another picture'),
      ],
      'tall.png',
    );
    const shown = await shownPicture('');
    const stage = shown.parentElement;
    if (!stage) throw new Error('the picture has no stage');
    await settleAnimations();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect.element(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled();
    await settleAnimations();
    expect(shown.getBoundingClientRect().height).toBeCloseTo(shown.offsetHeight * 1.5, 0);

    await userEvent.keyboard('{ArrowUp>5/}');
    await expect
      .poll(() => shown.getBoundingClientRect().top - stage.getBoundingClientRect().top)
      .toBeGreaterThan(-0.5);

    await userEvent.keyboard('{ArrowDown>5/}');
    await expect
      .poll(() => shown.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(pageButtonBoxes()[0].top);
  });

  test('in a wide window the paging buttons stand beside the picture, halfway up', async () => {
    await setWindowSize(1024, 768);
    await openViewer(THREE, 'first.png');
    const shown = await shownPicture('The share page');
    const stage = document.querySelector('[data-image-viewer-stage]');
    if (!stage) throw new Error('the viewer has no stage');

    await expect
      .poll(() => {
        const [left, right] = pageButtonBoxes();
        const photo = shown.getBoundingClientRect();
        const area = stage.getBoundingClientRect();
        const middle = area.top + area.height / 2;
        return {
          beside: left.right <= photo.left && right.left >= photo.right,
          halfwayUp: [left, right].every((box) => Math.abs(box.top + box.height / 2 - middle) <= 1),
        };
      })
      .toEqual({ beside: true, halfwayUp: true });
  });

  test('a lone image has no counter and no paging buttons', async () => {
    await openViewer([THREE[0]], 'first.png');

    expect(page.getByRole('button', { name: /image$/ }).elements()).toHaveLength(0);
    expect(page.getByText(/of 1$/).elements()).toHaveLength(0);
  });
});
