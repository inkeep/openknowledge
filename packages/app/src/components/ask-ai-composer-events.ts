import { pageEvent } from '@/lib/page-event';

export const { emit: emitOpenAskAiComposer, subscribe: subscribeToOpenAskAiComposer } = pageEvent(
  'openknowledge:open-ask-ai-composer',
);
