import type { FrontmatterBinding, FrontmatterPlace } from '@inkeep/openknowledge-core/bridge';
import type { FrontmatterMap } from '@inkeep/openknowledge-core/frontmatter/schema';
import { createContext, type ReactNode, use, useRef } from 'react';

const FrontmatterBindingContext = createContext<FrontmatterBinding | null>(null);
const FrontmatterPathContext = createContext('');

export const EditPlaceContext = createContext<FrontmatterPlace>({ path: [], shown: {} });

interface ProviderProps {
  binding: FrontmatterBinding | null;
  documentPath: string;
  shown: FrontmatterMap;
  children: ReactNode;
}

export function FrontmatterBindingProvider({
  binding,
  documentPath,
  shown,
  children,
}: ProviderProps) {
  return (
    <FrontmatterBindingContext value={binding}>
      <FrontmatterPathContext value={documentPath}>
        <EditPlaceContext value={{ path: [], shown }}>{children}</EditPlaceContext>
      </FrontmatterPathContext>
    </FrontmatterBindingContext>
  );
}

export function useEditStart() {
  const place = use(EditPlaceContext);
  const begunAt = useRef<FrontmatterPlace | undefined>(undefined);
  const begin = () => {
    begunAt.current = place;
  };
  return { begunAt, begin };
}

export function useFrontmatterBinding(): FrontmatterBinding | null {
  return use(FrontmatterBindingContext);
}

export function useFrontmatterPath(): string {
  return use(FrontmatterPathContext);
}
