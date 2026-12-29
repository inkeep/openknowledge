import type { FocusEvent } from 'react';

export const isLeftForAnotherWindow = ({ currentTarget }: FocusEvent) =>
  document.activeElement === currentTarget;
