import type { ReactNode } from 'react';
import { OpenInAgentSubmenu, type OpenInAgentSubmenuProps } from './OpenInAgentSubmenu';

export function OpenInAgentContextSubmenu(props: OpenInAgentSubmenuProps): ReactNode {
  return <OpenInAgentSubmenu {...props} menuKind="dropdown" testIdPrefix="file-tree" />;
}
