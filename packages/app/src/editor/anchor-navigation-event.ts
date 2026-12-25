import { pageEvent } from '@/lib/page-event';

export const REPEAT_ANCHOR_NAV_EVENT = 'openknowledge:repeat-anchor-nav';

export const { emit: requestRepeatAnchorNavigation, subscribe: subscribeToRepeatAnchorNavigation } =
  pageEvent(REPEAT_ANCHOR_NAV_EVENT);
