import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchIntent,
  terminalLaunchIntent,
} from './terminal-launch-events';

export function useTerminalLaunches(enabled: boolean, onLaunch: () => void) {
  const [waiting, setWaiting] = useState<readonly TerminalLaunchIntent[]>([]);
  const nonceRef = useRef(0);
  const reveal = useEffectEvent(onLaunch);
  const drop = () => {
    if (waiting.length === 0) return;
    for (const launch of waiting) launch.receipt?.settle(false);
    setWaiting([]);
  };
  const dropOnLeave = useEffectEvent(drop);

  useEffect(() => {
    if (!enabled) return;
    const stop = subscribeToTerminalLaunchRequests((request) => {
      reveal();
      nonceRef.current += 1;
      const launch = terminalLaunchIntent(request, nonceRef.current);
      setWaiting((launches) => [...launches, launch]);
    });
    return () => {
      stop();
      dropOnLeave();
    };
  }, [enabled]);

  return {
    next: waiting[0] ?? null,
    take: (taken: TerminalLaunchIntent) =>
      setWaiting((launches) => launches.filter((launch) => launch !== taken)),
    drop,
  };
}
