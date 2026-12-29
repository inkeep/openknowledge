export type VisitPlace = 'brain' | 'settings';

export type SidebarVisit =
  | { readonly place: 'home' }
  | { readonly place: VisitPlace; readonly expanded: boolean };

export type SidebarVisitEvent =
  | { readonly kind: 'entered'; readonly place: SidebarVisit['place'] }
  | { readonly kind: 'expanded-changed'; readonly expanded: boolean };

export type ShellSidebarView =
  | { readonly kind: 'workspace'; readonly open: boolean }
  | { readonly kind: 'visit'; readonly expanded: boolean }
  | { readonly kind: 'signed-out' };

export type ShellSidebarChange =
  | { readonly kind: 'none' }
  | { readonly kind: 'save-preference'; readonly open: boolean }
  | { readonly kind: 'visit'; readonly event: SidebarVisitEvent };

const EXPANDED_ON_ENTRY: Readonly<Record<VisitPlace, boolean>> = { brain: false, settings: true };

export function enterSidebarPlace(place: SidebarVisit['place']): SidebarVisit {
  return place === 'home' ? { place } : { place, expanded: EXPANDED_ON_ENTRY[place] };
}

export function transitionSidebarVisit(
  visit: SidebarVisit,
  event: SidebarVisitEvent,
): SidebarVisit {
  switch (event.kind) {
    case 'entered':
      return enterSidebarPlace(event.place);
    case 'expanded-changed':
      return visit.place === 'home' ? visit : { place: visit.place, expanded: event.expanded };
    default:
      return assertNeverSidebarVisitEvent(event);
  }
}

export function deriveShellSidebar({
  visit,
  savedOpen,
  accountEnded,
}: {
  readonly visit: SidebarVisit;
  readonly savedOpen: boolean;
  readonly accountEnded: boolean;
}): ShellSidebarView {
  if (accountEnded) return { kind: 'signed-out' };
  return visit.place === 'home'
    ? { kind: 'workspace', open: savedOpen }
    : { kind: 'visit', expanded: visit.expanded };
}

export function shellSidebarOpen(view: ShellSidebarView): boolean {
  switch (view.kind) {
    case 'workspace':
      return view.open;
    case 'visit':
      return view.expanded;
    case 'signed-out':
      return true;
    default:
      return assertNeverShellSidebarView(view);
  }
}

export function shellSidebarChange(view: ShellSidebarView, open: boolean): ShellSidebarChange {
  switch (view.kind) {
    case 'workspace':
      return { kind: 'save-preference', open };
    case 'visit':
      return { kind: 'visit', event: { kind: 'expanded-changed', expanded: open } };
    case 'signed-out':
      return { kind: 'none' };
    default:
      return assertNeverShellSidebarView(view);
  }
}

function assertNeverSidebarVisitEvent(event: never): never {
  throw new Error(`Unhandled sidebar visit event: ${JSON.stringify(event)}`);
}

function assertNeverShellSidebarView(view: never): never {
  throw new Error(`Unhandled shell sidebar view: ${JSON.stringify(view)}`);
}
