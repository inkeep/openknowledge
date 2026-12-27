'use client';

import type { Framework } from 'fumadocs-core/framework';
import type { DefaultSearchDialogProps } from 'fumadocs-ui/components/dialog/search-default';
import { RootProvider } from 'fumadocs-ui/provider/next';
import Link from 'next/link';
import { lazy, type ReactNode, useEffect, useState } from 'react';
import { ISOLATED } from '@/lib/site';
import { captureLocalSearchKey } from './local-search-key';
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

const DefaultSearchDialog = lazy(() => import('fumadocs-ui/components/dialog/search-default'));

function LocalSearchDialog(props: DefaultSearchDialogProps) {
  return (
    <div className="contents" onKeyDownCapture={captureLocalSearchKey}>
      <DefaultSearchDialog {...props} />
    </div>
  );
}

export function DocsProvider({ children }: { children: ReactNode }) {
  return (
    <RootProvider
      components={{ Link: DocsLink }}
      theme={{ enabled: false }}
      search={
        profile === 'local'
          ? { SearchDialog: LocalSearchDialog, hotKey }
          : profile === 'disabled'
            ? { enabled: false }
            : { SearchDialog, hotKey }
      }
    >
      {children}
    </RootProvider>
  );
}
