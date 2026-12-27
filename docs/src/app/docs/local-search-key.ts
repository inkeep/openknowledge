import type { KeyboardEvent } from 'react';
import { isComposing } from './search-focus';

export function captureLocalSearchKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || isComposing(event.nativeEvent)) return;

  const { target } = event;
  if (
    target instanceof HTMLButtonElement &&
    target.matches('[data-fd-search-dialog-input] + button')
  ) {
    event.stopPropagation();
  }
}
