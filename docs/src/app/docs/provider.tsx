'use client';

import type { Framework } from 'fumadocs-core/framework';
import { RootProvider } from 'fumadocs-ui/provider/next';
import Link from 'next/link';
import { type ReactNode, useEffect, useState } from 'react';
import { ISOLATED } from '@/lib/site';
import { SearchDialog } from './search-dialog';
import { isComposing } from './search-focus';
import { searchProfile } from './search-intent';

const SHOW_ASK_AI: boolean = false;
const profile = searchProfile(
  Boolean(ISOLATED) || !SHOW_ASK_AI,
  process.env.NEXT_PUBLIC_INKEEP_API_KEY,
);

if (profile === 'disabled') console.warn('NEXT_PUBLIC_INKEEP_API_KEY not configured.');

const DocsLink: NonNullable<Framework['Link']> = ({ href, prefetch, children, ...props }) => {
  if (!href || href === '/')
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  return (
    <Link href={href} prefetch={prefetch} {...props}>
      {children}
    </Link>
  );
};

function ModifierKey() {
  const [label, setLabel] = useState('⌘');
  useEffect(() => {
    if (navigator.userAgent.includes('Windows')) setLabel('Ctrl');
  }, []);
  return label;
}

const hotKey = [
  {
    key: (e: KeyboardEvent) =>
      !e.defaultPrevented && !e.repeat && !isComposing(e) && (e.metaKey || e.ctrlKey),
    display: <ModifierKey />,
  },
  { key: 'k', display: 'K' },
];

export function DocsProvider({ children }: { children: ReactNode }) {
  return (
    <RootProvider
      components={{ Link: DocsLink }}
      theme={{ enabled: false }}
      search={
        profile === 'local'
          ? { hotKey }
          : profile === 'disabled'
            ? { enabled: false }
            : { SearchDialog, hotKey }
      }
    >
      {children}
    </RootProvider>
  );
}
