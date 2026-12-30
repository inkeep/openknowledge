import { useEffect, useEffectEvent, useRef } from 'react';
import {
  type AccessRetry,
  automaticRecheckDelayMs,
  NO_AUTOMATIC_RETRY,
} from '@/lib/brain-admission-state';

export interface FailedAccessCheck {
  readonly retry?: AccessRetry;
}

export function useAutomaticRecheck(failed: FailedAccessCheck | null, recheck: () => void): void {
  const failures = useRef(0);
  const askAgain = useEffectEvent(recheck);
  useEffect(() => {
    if (failed === null) return;
    failures.current += 1;
    const delay = automaticRecheckDelayMs(failed.retry ?? NO_AUTOMATIC_RETRY, failures.current);
    if (delay === null) return;
    const timer = setTimeout(askAgain, delay);
    return () => clearTimeout(timer);
  }, [failed]);
}
