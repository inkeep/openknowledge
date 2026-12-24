import { useEffect, useEffectEvent, useState } from 'react';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { type ChatLaunches, createChatLaunches } from '@/lib/acp/chat-launch';

export function useAgentThreadLaunches(enabled: boolean, onLaunch: () => void): ChatLaunches {
  const [launches] = useState(createChatLaunches);
  const reveal = useEffectEvent(onLaunch);

  useEffect(() => {
    if (!enabled) return;
    launches.comeBack();
    const stop = subscribeToAgentThreadLaunchRequests((detail: AgentThreadLaunchDetail) => {
      reveal();
      launches.request(detail);
    });
    return () => {
      stop();
      launches.leave();
    };
  }, [enabled, launches]);

  return launches;
}
