import { cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { useHandFocusOn } from './focus-return';

afterEach(cleanup);

function Notice({ claimsFocus = false }: { claimsFocus?: boolean }) {
  const [shown, setShown] = useState(true);
  const [presses, setPresses] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const notice = useHandFocusOn(() => heading.current?.focus());
  return (
    <>
      {shown ? (
        <div ref={notice}>
          <button type="button" onClick={() => setPresses((count) => count + 1)}>
            Pressed {presses}
          </button>
          <button type="button" onClick={() => setShown(false)}>
            Dismiss
          </button>
        </div>
      ) : (
        <>
          <h2 ref={heading} tabIndex={-1}>
            Connected
          </h2>
          {claimsFocus ? (
            <button type="button" ref={(next) => next?.focus()}>
              Next step
            </button>
          ) : null}
        </>
      )}
    </>
  );
}

test('focus moves to what the page chose when the part that held it goes away', async () => {
  render(<Notice />);
  screen.getByRole('button', { name: 'Dismiss' }).focus();

  await userEvent.keyboard('{Enter}');

  await expect.element(screen.getByRole('heading', { name: 'Connected' })).toHaveFocus();
});

test('focus stays put while the part only updates', async () => {
  render(<Notice />);
  const press = screen.getByRole('button', { name: 'Pressed 0' });
  press.focus();

  await userEvent.keyboard('{Enter}');

  await expect.element(press).toHaveTextContent('Pressed 1');
  expect(document.activeElement).toBe(press);
});

test('a part that goes away without holding focus moves nothing', async () => {
  function Page({ failed }: { failed: boolean }) {
    const list = useRef<HTMLUListElement>(null);
    const retry = useHandFocusOn(() => list.current?.focus());
    return (
      <>
        <ul ref={list} tabIndex={-1} aria-label="Brains" />
        {failed ? (
          <button type="button" ref={retry}>
            Try again
          </button>
        ) : null}
      </>
    );
  }
  const { rerender } = render(<Page failed />);
  expect(document.activeElement).toBe(document.body);

  rerender(<Page failed={false} />);
  await new Promise((resolve) => requestAnimationFrame(resolve));

  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(document.activeElement).toBe(document.body);
});

test('focus claimed by what replaced the part is left alone', async () => {
  render(<Notice claimsFocus />);
  screen.getByRole('button', { name: 'Dismiss' }).focus();

  await userEvent.keyboard('{Enter}');

  await expect.element(screen.getByRole('button', { name: 'Next step' })).toHaveFocus();
});

test('nothing else in the same update sees focus as lost when the target is already there', async () => {
  let seen: Element | null = null;
  function Page() {
    const [shown, setShown] = useState(true);
    const list = useRef<HTMLUListElement>(null);
    const retry = useHandFocusOn(() => list.current?.focus());
    useLayoutEffect(() => {
      if (!shown) seen = document.activeElement;
    }, [shown]);
    return (
      <>
        <ul ref={list} tabIndex={-1} aria-label="Brains" />
        {shown ? (
          <button type="button" ref={retry} onClick={() => setShown(false)}>
            Try again
          </button>
        ) : null}
      </>
    );
  }
  render(<Page />);
  screen.getByRole('button', { name: 'Try again' }).focus();

  await userEvent.keyboard('{Enter}');

  await expect.element(screen.getByRole('list', { name: 'Brains' })).toHaveFocus();
  expect(seen).toBe(screen.getByRole('list', { name: 'Brains' }));
});

test('a closing menu leaves the keyboard on a page that took it meanwhile', async () => {
  function Actions() {
    const button = useRef<HTMLButtonElement>(null);
    return (
      <>
        <DropdownMenu>
          <DropdownMenuTrigger ref={button}>Actions</DropdownMenuTrigger>
          <DropdownMenuContent finalFocus={button}>
            <DropdownMenuItem>Copy link</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <section aria-label="Page" data-editor-region="" tabIndex={-1} />
      </>
    );
  }
  render(<Actions />);
  await page.getByRole('button', { name: 'Actions' }).click();
  const menu = page.getByRole('menu');
  await expect.element(menu).toBeVisible();
  const exit = menu.element().animate({ opacity: [1, 0] }, 1000);
  exit.pause();
  onTestFinished(() => exit.cancel());
  await userEvent.keyboard('{Escape}');
  await expect.element(menu).toHaveAttribute('data-closed');
  const openedPage = page.getByRole('region', { name: 'Page' });
  openedPage.element().focus();

  exit.finish();
  await expect.element(menu).not.toBeInTheDocument();
  expect(openedPage.element()).toHaveFocus();
});
