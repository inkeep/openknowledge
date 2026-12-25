'use client';

import { CodeBlock, Pre } from 'fumadocs-ui/components/codeblock';
import type { ComponentProps } from 'react';

function manageTabStop(region: HTMLElement | null | undefined) {
  if (!region) return undefined;
  const sync = () => {
    const overflows =
      region.scrollWidth > region.clientWidth + 1 || region.scrollHeight > region.clientHeight + 1;
    if (overflows) region.tabIndex = 0;
    else if (document.activeElement !== region) region.removeAttribute('tabindex');
  };
  const observer = new ResizeObserver(sync);
  for (const node of [region, ...region.children]) observer.observe(node);
  region.addEventListener('focusout', sync);
  void document.fonts.ready.then(sync);
  return () => {
    observer.disconnect();
    region.removeEventListener('focusout', sync);
  };
}

function manageCodeTabStop(figure: HTMLElement | null) {
  return manageTabStop(figure?.querySelector<HTMLElement>('.fd-scroll-container'));
}

export function ScrollableTable(props: ComponentProps<'table'>) {
  return (
    <div
      ref={manageTabStop}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container: a wide table scrolls sideways, and Safari leaves overflow:auto elements out of the tab order.
      tabIndex={0}
      className="relative overflow-auto prose-no-margin my-6"
    >
      <table {...props} />
    </div>
  );
}

export function ScrollableCode({ children, ...props }: ComponentProps<'pre'>) {
  return (
    <CodeBlock {...props} ref={manageCodeTabStop}>
      <Pre>{children}</Pre>
    </CodeBlock>
  );
}
