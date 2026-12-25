import { act, render } from '@testing-library/react';
import { createRef } from 'react';
import {
  Group,
  type GroupImperativeHandle,
  Panel,
  type PanelImperativeHandle,
  Separator,
} from 'react-resizable-panels';
import { afterEach, assert, describe, expect, type TestContext, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';

const GROUP_SIZE = 900;
const RIGHT_DEFAULT_PCT = 40;

let mouseHeld = false;

async function releaseMouse() {
  if (!mouseHeld) return;
  await userEvent.pointer({ keys: '[/MouseLeft]' });
  mouseHeld = false;
}

afterEach(releaseMouse);

async function startDrag(separator: Locator, onTestFinished: TestContext['onTestFinished']) {
  await expect.element(separator).toBeVisible();
  const divider = separator.element();
  assert(divider instanceof HTMLElement, 'the separator is an HTML element');
  const presses: PointerEvent[] = [];
  const recordPress = (press: PointerEvent) => {
    presses.push(press);
  };
  divider.addEventListener('pointerdown', recordPress, { once: true });
  onTestFinished(() => divider.removeEventListener('pointerdown', recordPress));
  mouseHeld = true;
  await userEvent.pointer({ target: separator, keys: '[MouseLeft>]' });

  const [press] = presses;
  assert(press, 'the separator received the press');
  expect(press.isTrusted).toBe(true);
  expect(press.defaultPrevented).toBe(true);
  return press;
}

describe('react-resizable-panels collapse at a cancelled drag, which the document panel reads', () => {
  test('a real drag that dips the right panel to measured collapse still reads collapsed at pointercancel and releases on a drag-free expansion', async ({
    onTestFinished,
  }) => {
    const groupRef = createRef<GroupImperativeHandle>();
    const panelRef = createRef<PanelImperativeHandle>();
    render(
      <Group orientation="horizontal" groupRef={groupRef} style={{ width: GROUP_SIZE, height: 80 }}>
        <Panel id="editor" minSize="10%">
          editor
        </Panel>
        <Separator style={{ width: 8 }} />
        <Panel
          id="right"
          collapsible
          collapsedSize={0}
          minSize="20%"
          defaultSize={`${RIGHT_DEFAULT_PCT}%`}
          panelRef={panelRef}
        >
          right
        </Panel>
      </Group>,
    );
    const group = groupRef.current;
    const panel = panelRef.current;
    assert(group && panel, 'the imperative handles are attached');
    expect(panel.isCollapsed()).toBe(false);
    expect(group.getLayout().right).toBeCloseTo(RIGHT_DEFAULT_PCT);

    const down = await startDrag(page.getByRole('separator'), onTestFinished);
    const exit = {
      clientX: down.clientX + GROUP_SIZE,
      clientY: down.clientY,
      pointerId: down.pointerId,
      pointerType: down.pointerType,
    };

    act(() => document.dispatchEvent(new PointerEvent('pointerleave', exit)));

    expect(group.getLayout().right).toBe(0);
    expect(panel.isCollapsed()).toBe(true);

    act(() => document.dispatchEvent(new PointerEvent('pointercancel', exit)));

    expect(group.getLayout().right).toBe(0);
    expect(panel.isCollapsed()).toBe(true);

    act(() => panel.expand());

    expect(group.getLayout().right).toBeGreaterThan(0);
    expect(panel.isCollapsed()).toBe(false);
  });
});
