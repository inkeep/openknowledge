import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  readsOnline,
  releaseFilePanelCase,
  renderAppWithFreshFilePanel,
  silenceExpectedErrors,
} from './FilePanel.lazy.test-helper';

const REST_OF_APP = <p>The rest of the app</p>;

const MODULE_ERROR = "Cannot read properties of undefined (reading 'versions')";

vi.mock('./FileTimeline', () => ({
  get FileTimeline() {
    throw new TypeError(MODULE_ERROR);
  },
}));

beforeEach(() => {
  silenceExpectedErrors();
});

afterEach(releaseFilePanelCase);

test('a Timeline import that fails for a reason other than loading its chunk stays in the panel, and offers Reload once trying again has brought back the same error', async () => {
  readsOnline(true);

  await renderAppWithFreshFilePanel(REST_OF_APP);

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe("Couldn't display this panel");
  expect(screen.getByRole('heading', { name: 'Timeline' })).toBeTruthy();
  expect(screen.getByText('The rest of the app')).toBeTruthy();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.getByText('The rest of the app')).toBeTruthy();
});
