import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './base-tooltip';

afterEach(cleanup);

describe('tooltips beside a window drag region', () => {
  withAppStylesheet();

  test('a tooltip turns the drag strip no-drag while open, and the strip is drag again once the pointer crossing it closes the tooltip', async () => {
    render(
      <TooltipProvider>
        <header className="flex h-10 items-center">
          <Tooltip>
            <TooltipTrigger
              data-testid="trigger"
              className="[-webkit-app-region:no-drag]"
              type="button"
            >
              Cloud
            </TooltipTrigger>
            <TooltipContent>Cloud build</TooltipContent>
          </Tooltip>
          <div
            data-electron-drag=""
            data-testid="drag-strip"
            className="h-10 w-[300px] [-webkit-app-region:drag]"
          />
        </header>
      </TooltipProvider>,
    );
    const dragStrip = screen.getByTestId('drag-strip');
    const appRegion = () => getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region');
    const tooltip = () => document.querySelector('[data-slot="tooltip-content"]');
    expect(appRegion()).toBe('drag');

    await userEvent.hover(screen.getByTestId('trigger'));
    await expect.poll(tooltip).not.toBeNull();
    expect(appRegion()).toBe('no-drag');

    await userEvent.hover(dragStrip, { position: { x: 150, y: 20 } });
    await userEvent.hover(dragStrip, { position: { x: 250, y: 20 } });
    await expect.poll(tooltip).toBeNull();
    expect(appRegion()).toBe('drag');
  });
});
