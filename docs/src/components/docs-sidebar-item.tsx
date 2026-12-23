'use client';

import type * as PageTree from 'fumadocs-core/page-tree';
import { SidebarItem, useFolderDepth } from 'fumadocs-ui/components/sidebar/base';
import { useTreePath } from 'fumadocs-ui/contexts/tree';
import { ArrowUpRight } from 'lucide-react';
import { docsSidebarLabel } from '@/lib/sidebar-title';
import { cn } from '@/lib/utils';

export function DocsSidebarItem({ item }: { item: PageTree.Item }) {
  const active = useTreePath().includes(item);
  const depth = useFolderDepth();

  return (
    <SidebarItem
      href={item.url}
      external={item.external}
      icon={item.icon}
      active={active}
      style={{ paddingInlineStart: `calc(${2 + 3 * depth} * var(--spacing))` }}
      className={cn(
        'relative flex items-center gap-2 rounded-lg p-2 text-start text-fd-muted-foreground wrap-anywhere transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80 hover:transition-none data-[active=true]:bg-fd-primary/10 data-[active=true]:text-fd-primary data-[active=true]:hover:transition-colors [&_svg]:size-4 [&_svg]:shrink-0',
        active &&
          depth > 0 &&
          'before:absolute before:inset-y-2.5 before:inset-s-2.5 before:w-px before:bg-fd-primary',
      )}
    >
      {docsSidebarLabel(item)}
      {item.external && (
        <>
          {item.icon != null && <ArrowUpRight className="-ms-1" aria-hidden="true" />}
          <span className="sr-only"> (opens in a new tab)</span>
        </>
      )}
    </SidebarItem>
  );
}
