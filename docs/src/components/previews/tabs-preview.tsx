'use client';

import {
  Children,
  type FocusEvent,
  isValidElement,
  type KeyboardEvent,
  type ReactNode,
  useId,
  useState,
} from 'react';

type TabPreviewProps = { label: string; children?: ReactNode };

const focusMoves: Record<string, (index: number, count: number) => number> = {
  ArrowRight: (index, count) => (index + 1) % count,
  ArrowLeft: (index, count) => (index - 1 + count) % count,
  Home: () => 0,
  End: (_index, count) => count - 1,
};

export function TabPreview({ children }: TabPreviewProps) {
  return <>{children}</>;
}

export function TabsPreview({ children }: { children?: ReactNode }) {
  const id = useId();
  const [selected, setSelected] = useState(0);
  const [focused, setFocused] = useState<number | null>(null);
  const tabs = Children.toArray(children)
    .filter(isValidElement<TabPreviewProps>)
    .map(({ key, props }) => ({ ...props, key }))
    .filter((tab) => tab.label);
  if (tabs.length === 0) return null;
  const active = Math.min(selected, tabs.length - 1);
  const tabStop = focused ?? active;
  const triggerId = (index: number) => `${id}-tab-${index}`;
  const panelId = (index: number) => `${id}-panel-${index}`;

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const move = focusMoves[event.key];
    if (!move || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    document.getElementById(triggerId(move(index, tabs.length)))?.focus();
  }

  function leaveTabList(event: FocusEvent<HTMLDivElement>) {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setFocused(null);
  }

  return (
    <div className="flex w-full flex-col">
      <div
        role="tablist"
        aria-orientation="horizontal"
        onBlur={leaveTabList}
        className="not-prose mb-3 flex flex-wrap gap-1 border-fd-border border-b text-fd-secondary-foreground"
      >
        {tabs.map(({ key, label }, index) => (
          <button
            key={key}
            id={triggerId(index)}
            type="button"
            role="tab"
            aria-selected={index === active}
            aria-controls={panelId(index)}
            tabIndex={index === tabStop ? 0 : -1}
            onClick={() => setSelected(index)}
            onFocus={() => setFocused(index)}
            onKeyDown={(event) => moveFocus(event, index)}
            className="-mb-px inline-flex items-center gap-2 whitespace-nowrap border-transparent border-b-2 px-3 py-1.5 font-normal text-fd-muted-foreground text-sm hover:text-fd-foreground focus-visible:outline-2 focus-visible:outline-fd-ring aria-selected:border-fd-primary aria-selected:text-fd-foreground"
          >
            {label}
          </button>
        ))}
      </div>
      {tabs.map(({ key, children: body }, index) => (
        <div
          key={key}
          id={panelId(index)}
          role="tabpanel"
          aria-labelledby={triggerId(index)}
          tabIndex={0}
          hidden={index !== active}
          className="prose-no-margin text-fd-foreground text-sm outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-fd-ring"
        >
          {body}
        </div>
      ))}
    </div>
  );
}
