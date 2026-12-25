import { pageEvent } from '@/lib/page-event';

export const { emit: emitOpenLinkEditPopover, subscribe: subscribeToOpenLinkEditPopover } =
  pageEvent('openknowledge:open-link-edit-popover');
