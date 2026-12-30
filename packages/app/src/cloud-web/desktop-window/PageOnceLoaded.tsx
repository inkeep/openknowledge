import { type ReactNode, useEffect, useState } from 'react';
import { NothingDrawnYet } from './DesktopWindowPage';

type LoadedPage = { readonly page: ReactNode } | { readonly failure: unknown };

export function PageOnceLoaded({ load }: { load: () => Promise<ReactNode> }) {
  const [loaded, setLoaded] = useState<LoadedPage | null>(null);
  useEffect(() => {
    let current = true;
    const show = (next: LoadedPage) => {
      if (current) setLoaded(next);
    };
    load().then(
      (page) => show({ page }),
      (failure: unknown) => show({ failure }),
    );
    return () => {
      current = false;
    };
  }, [load]);
  if (loaded === null) return <NothingDrawnYet />;
  if ('failure' in loaded) throw loaded.failure;
  return loaded.page;
}
