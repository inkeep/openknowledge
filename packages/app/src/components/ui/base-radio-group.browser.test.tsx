import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  applyTheme,
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { SegmentedRadioGroup, SegmentedRadioItem } from './base-radio-group';

afterEach(async () => {
  applyTheme('light');
  await parkPointerInCorner(userEvent);
});

describe('a segmented choice', () => {
  test.each(THEMES)(
    'keeps every option readable at AA contrast in the %s theme, at rest and under the pointer',
    async (theme) => {
      applyTheme(theme);
      renderWithI18n(
        <SegmentedRadioGroup aria-label="Billing" defaultValue="month">
          <SegmentedRadioItem value="month">Monthly</SegmentedRadioItem>
          <SegmentedRadioItem value="year">Yearly</SegmentedRadioItem>
        </SegmentedRadioGroup>,
      );
      const group = screen.getByRole('radiogroup', { name: 'Billing' });
      const yearly = within(group).getByRole('radio', { name: 'Yearly', checked: false });
      await parkPointerInCorner(userEvent);
      await settleAnimations();

      const atRest = await colorContrastOf(group);
      expect(atRest.checked).toHaveLength(2);
      expect(atRest.failing).toEqual([]);
      expect(atRest.undetermined).toEqual([]);

      await userEvent.hover(yearly);
      expect(yearly.matches(':hover')).toBe(true);
      await settleAnimations();

      const underPointer = await colorContrastOf(group);
      expect(underPointer.checked).toHaveLength(2);
      expect(underPointer.failing).toEqual([]);
      expect(underPointer.undetermined).toEqual([]);
    },
  );
});
