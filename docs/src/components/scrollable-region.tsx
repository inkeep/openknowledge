'use client';

import { CodeBlock, Pre } from 'fumadocs-ui/components/codeblock';
import type { ComponentProps } from 'react';

const TAB_STOP_ATTRIBUTES = ['tabindex', 'role', 'aria-label'];

function manageTabStop(region: HTMLElement | null | undefined) {
  if (!region) return undefined;
  const tabStop = TAB_STOP_ATTRIBUTES.map(
    (name) => [name, region.getAttribute(name) ?? ''] as const,
  );
  const sync = () => {
    const overflows =
      region.scrollWidth > region.clientWidth + 1 || region.scrollHeight > region.clientHeight + 1;
    if (overflows) for (const [name, value] of tabStop) region.setAttribute(name, value);
    else if (document.activeElement !== region)
      for (const [name] of tabStop) region.removeAttribute(name);
  };
  const observer = new ResizeObserver(sync);
  for (const node of [region, ...region.children]) observer.observe(node);
  region.addEventListener('focusout', sync);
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
    // biome-ignore lint/a11y/useSemanticElements: <fieldset> groups form controls; this box only scrolls a table.
    <div
      ref={manageTabStop}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container: a wide table scrolls sideways, and Safari leaves overflow:auto elements out of the tab order.
      tabIndex={0}
      role="group"
      aria-label="Table"
      className="relative overflow-auto prose-no-margin my-6"
    >
      <table {...props} />
    </div>
  );
}

export function ScrollableCode({ children, ...props }: ComponentProps<'pre'>) {
  return (
    <CodeBlock
      {...props}
      ref={manageCodeTabStop}
      viewportProps={{ role: 'group', 'aria-label': props.title || 'Code' }}
    >
      <Pre>{children}</Pre>
    </CodeBlock>
  );
}
