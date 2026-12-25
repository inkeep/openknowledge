import { useReducer } from 'react';

interface LaunchError {
  readonly text: string | null;
  readonly attempt: number;
}

export function useLaunchError() {
  return useReducer(
    (shown: LaunchError, text: string | null): LaunchError => ({
      text,
      attempt: shown.attempt + 1,
    }),
    { text: null, attempt: 0 },
  );
}
