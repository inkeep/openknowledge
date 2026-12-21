import { createContext } from 'react';
import type { DocPathResolver } from './doc-path-links';

export const DocPathResolverContext = createContext<DocPathResolver | null>(null);
