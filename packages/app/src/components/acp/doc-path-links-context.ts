import { createContext } from 'react';
import type { ListedPageFilenames } from '@/components/PageListContext';
import type { DocumentIndex } from '@/editor/document-index';
import type { DocPathResolver } from './doc-path-links';

export const DocPathResolverContext = createContext<DocPathResolver | null>(null);

export interface PlacePages {
  readonly documentIndex: DocumentIndex;
  readonly listedPageFilenames: ListedPageFilenames | undefined;
}

export const HeldPlacePagesContext = createContext<PlacePages | null>(null);
