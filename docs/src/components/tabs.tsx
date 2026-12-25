'use client';

import {
  Tabs as FumadocsTabs,
  type TabProps,
  TabsContent,
  TabsList,
  type TabsProps,
  TabsTrigger,
} from 'fumadocs-ui/components/tabs';
import { Children, isValidElement } from 'react';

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
  'aria-label': listLabel,
  defaultIndex = 0,
  defaultValue,
  ...rest
}: TabsProps & { items: string[] }) {
  const panels = Children.toArray(children).filter(isValidElement<TabProps>);
  const tabs = items.map((item, index) => {
    const props = panels[index].props;
    const id = props.id ?? composeTabId(item, groupId) ?? `tab-${index + 1}`;
    const value = (props.value ?? item).toLowerCase().replace(/\s/, '-');
    return { item, id, value, props };
  });

  return (
    <FumadocsTabs
      {...rest}
      groupId={groupId}
      updateAnchor={updateAnchor}
      defaultValue={defaultValue ?? tabs[defaultIndex].value}
    >
      <TabsList activateOnFocus aria-label={listLabel}>
        {label && <span className="my-auto me-auto text-sm font-medium">{label}</span>}
        {tabs.map(({ id, value, item }) => (
          <TabsTrigger key={id} id={`${id}-tab`} value={value} aria-controls={id}>
            {item}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map(({ id, value, props }) => (
        <TabsContent
          key={id}
          {...props}
          id={id}
          value={value}
          keepMounted
          aria-labelledby={`${id}-tab`}
          render={(panel) => <div {...panel} id={id} />}
        />
      ))}
    </FumadocsTabs>
  );
}
