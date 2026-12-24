import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';

async function preferReducedMotion() {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
}

async function scaleWhilePressed(button: HTMLElement): Promise<number> {
  const box = button.getBoundingClientRect();
  const left = {
    ...browserPoint(box.left + box.width / 2, box.top + box.height / 2),
    button: 'left',
    clickCount: 1,
  } as const;
  await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...left, buttons: 1 });
  onTestFinished(async () => {
    await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...left, buttons: 0 });
  });
  await expect.poll(() => button.matches(':active')).toBe(true);
  for (const animation of button.getAnimations()) animation.finish();
  return new DOMMatrix(getComputedStyle(button).transform).a;
}

const STILL: readonly {
  readonly when: string;
  readonly reducedMotion?: true;
  readonly button: ReactNode;
}[] = [
  { when: 'the person asked for less motion', reducedMotion: true, button: <Button>Save</Button> },
  {
    when: 'the button is disabled but can hold focus',
    button: (
      <Button disabled focusableWhenDisabled className="data-disabled:pointer-events-auto">
        Save
      </Button>
    ),
  },
  {
    when: 'the button is in a chat',
    button: (
      <div data-agent-thread-root="">
        <Button>Save</Button>
      </div>
    ),
  },
];

test('a button shrinks while it is pressed', async () => {
  render(<Button>Save</Button>);
  expect(await scaleWhilePressed(screen.getByRole('button'))).toBeLessThan(1);
});

test.each(STILL)(
  'a pressed button keeps its size when $when',
  async ({ reducedMotion, button }) => {
    if (reducedMotion) await preferReducedMotion();
    render(button);
    expect(await scaleWhilePressed(screen.getByRole('button'))).toBe(1);
  },
);
