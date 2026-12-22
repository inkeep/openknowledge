import {
  type FileInvitationLink,
  fileInvitationLinkOf,
} from '@/components/invitation/file-invitation-data';
import { invitationIdOf } from '@/components/invitation/invitation-data';
import { SETUP_PATH } from '@/components/setup/setup-workspace';

export type LauncherPage =
  | { readonly kind: 'setup' }
  | { readonly kind: 'file-invitation'; readonly link: FileInvitationLink }
  | { readonly kind: 'invitation'; readonly invitationId: string; readonly token?: string }
  | { readonly kind: 'welcome' };

export type DocumentHost =
  | { readonly kind: 'launcher'; readonly page: LauncherPage }
  | { readonly kind: 'app' };

export interface DocumentLocation {
  readonly launcherShell: boolean;
  readonly pathname: string;
  readonly search: string;
}

function launcherPageOf(pathname: string, search: string): LauncherPage {
  if (pathname === SETUP_PATH) return { kind: 'setup' };
  const link = fileInvitationLinkOf(pathname, search);
  if (link !== null) return { kind: 'file-invitation', link };
  const invitationId = invitationIdOf(pathname);
  if (invitationId === null) return { kind: 'welcome' };
  const token = new URLSearchParams(search).get('token');
  return { kind: 'invitation', invitationId, ...(token === null ? {} : { token }) };
}

export function deriveDocumentHost({
  launcherShell,
  pathname,
  search,
}: DocumentLocation): DocumentHost {
  if (!launcherShell) return { kind: 'app' };
  return { kind: 'launcher', page: launcherPageOf(pathname, search) };
}
