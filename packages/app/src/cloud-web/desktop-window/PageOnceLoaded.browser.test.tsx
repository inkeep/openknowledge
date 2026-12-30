import { act } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { DesktopWindowPage } from './DesktopWindowPage';
import { PageOnceLoaded } from './PageOnceLoaded';

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

test('the page of a desktop window is drawn in the next frames after it is loaded, although nothing was drawn just before', async () => {
  const loading = Promise.withResolvers<string>();
  const load = () => loading.promise;
  await act(async () => {
    renderWithI18n(
      <DesktopWindowPage>
        <PageOnceLoaded load={load} />
      </DesktopWindowPage>,
    );
  });

  loading.resolve('The page');
  for (let frame = 0; frame < 3; frame += 1) await nextFrame();

  expect(page.getByText('The page').elements()).toHaveLength(1);
});

test('a desktop window whose page could not start says so', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = Promise.reject(new Error('No start'));
  const load = () => failure;
  await act(async () => {
    renderWithI18n(
      <DesktopWindowPage>
        <PageOnceLoaded load={load} />
      </DesktopWindowPage>,
    );
  });

  await expect.element(page.getByRole('alert')).toBeVisible();
});
