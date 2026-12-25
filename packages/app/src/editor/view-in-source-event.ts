import { pageEvent } from '@/lib/page-event';

export const VIEW_IN_SOURCE_EVENT = 'openknowledge:view-in-source';

export interface ViewInSourceDetail {
  documentPath: string;
}

export const { emit: emitViewInSource, subscribe: subscribeToViewInSource } =
  pageEvent<ViewInSourceDetail>(VIEW_IN_SOURCE_EVENT);
