import { onlineManager } from '@tanstack/react-query';
import { useEffect, useEffectEvent } from 'react';

export function useOnReconnect(askAgain: () => void): void {
  const reconnected = useEffectEvent(askAgain);
  useEffect(
    () =>
      onlineManager.subscribe((isOnline) => {
        if (isOnline) reconnected();
      }),
    [],
  );
}
