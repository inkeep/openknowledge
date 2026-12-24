import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { ComposerSettingsTrigger } from '@/components/ComposerSettingsTrigger';

afterEach(cleanup);

function triggerHeight(): number {
  render(
    <ComposerSettingsTrigger label="Model: Sol" testId="trigger">
      Sol
    </ComposerSettingsTrigger>,
  );
  return page.getByTestId('trigger').element().getBoundingClientRect().height;
}

test('the composer settings trigger grows to a 40px touch target on a touch screen', async () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(triggerHeight()).toBe(40);
});
