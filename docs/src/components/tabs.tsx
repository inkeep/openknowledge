'use client';

import {
  Tabs as FumadocsTabs,
  type TabProps,
  TabsContent,
  TabsList,
  type TabsProps,
  TabsTrigger,
} from 'fumadocs-ui/components/tabs';
import { Tabs as TabsRoot } from 'fumadocs-ui/components/tabs.unstyled';
import { Children, isValidElement, useState } from 'react';
import { cn } from '../lib/utils';

export { Tab } from 'fumadocs-ui/components/tabs';

export function slugifyTabId(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function composeTabId(
  label: string | undefined,
  groupId: string | undefined,
): string | null {
  const labelSlug = label ? slugifyTabId(label) : '';
  if (!labelSlug) return null;
  const groupSlug = groupId ? slugifyTabId(groupId) : '';
  return groupSlug ? `${groupSlug}-${labelSlug}` : labelSlug;
}

export function Tabs({ items, updateAnchor = true, ...props }: TabsProps) {
  return items ? (
    <LinkedTabs {...props} items={items} updateAnchor={updateAnchor} />
  ) : (
    <FumadocsTabs {...props} updateAnchor={updateAnchor} />
  );
}

function LinkedTabs({
  items,
  groupId,
  updateAnchor,
  children,
  label,
  defaultIndex = 0,
  defaultValue,
  className,
  ...rest
}: TabsProps & { items: string[] }) {
  const panels = Children.toArray(children).filter(isValidElement<TabProps>);
  const tabs = items.map((item, index) => {
    const props = panels[index].props;
    const id = props.id ?? composeTabId(item, groupId) ?? `tab-${index + 1}`;
    const value = (props.value ?? item).toLowerCase().replace(/\s/, '-');
    return { item, id, value, props };
  });
  const [selected, setSelected] = useState(defaultValue ?? tabs[defaultIndex].value);

  return (
    <TabsRoot
      {...rest}
      groupId={groupId}
      updateAnchor={updateAnchor}
      className={cn(
        'my-4 flex flex-col overflow-hidden rounded-xl border bg-fd-secondary',
        className,
      )}
      value={selected}
      onValueChange={(value) => {
        if (tabs.some((tab) => tab.value === value)) setSelected(value);
      }}
    >
      <TabsList>
        {label && <span className="my-auto me-auto text-sm font-medium">{label}</span>}
        {tabs.map(({ id, value, item }) => (
          <TabsTrigger key={id} value={value} aria-controls={id}>
            {item}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map(({ id, value, props }) => (
        <TabsContent key={id} {...props} id={id} value={value} />
      ))}
    </TabsRoot>
  );
}
