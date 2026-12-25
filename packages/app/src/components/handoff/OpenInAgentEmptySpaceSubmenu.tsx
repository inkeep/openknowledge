import type { ReactNode } from 'react';
import { OpenInAgentSubmenu, type OpenInAgentSubmenuProps } from './OpenInAgentSubmenu';

export function OpenInAgentEmptySpaceSubmenu(props: OpenInAgentSubmenuProps): ReactNode {
  return <OpenInAgentSubmenu {...props} menuKind="context" testIdPrefix="empty-space" />;
}
