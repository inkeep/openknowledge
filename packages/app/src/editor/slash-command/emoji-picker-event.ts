import type { Editor } from '@tiptap/react';
import { pageEvent } from '@/lib/page-event';

export const { emit: openEmojiPickerForEditor, subscribe: subscribeToEmojiPickerOpens } =
  pageEvent<Editor>('ok:emoji-picker-open');
