import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffect, useRef } from 'react';
import { createLiveRegionQueue, type LiveRegionQueue } from './live-region-queue';

const ANNOUNCE_SPACING_MS = 150;
export const KEYS_AT_REST_MS = 1_000;

export function AgentNoticeAnnouncer({
  notices,
  openRequests,
  repliedAtSeq,
  agentName,
  replayThroughSeq,
}: {
  notices: readonly { readonly seq: number; readonly text: string }[];
  openRequests: readonly { readonly seq: number; readonly title: string }[];
  repliedAtSeq: number | undefined;
  agentName: string;
  replayThroughSeq: number;
}): ReactNode {
  const { t } = useLingui();
  const regionRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef<LiveRegionQueue | null>(null);
  const spokenThroughRef = useRef(Number.NEGATIVE_INFINITY);
  const requestsSpokenThroughRef = useRef(Number.NEGATIVE_INFINITY);
  const lastKeyAtRef = useRef(Number.NEGATIVE_INFINITY);

  useEffect(() => {
    const queue = createLiveRegionQueue({
      region: () => regionRef.current,
      spacingMs: ANNOUNCE_SPACING_MS,
    });
    queueRef.current = queue;
    return () => {
      queue.dispose();
      queueRef.current = null;
    };
  }, []);

  useEffect(() => {
    const noteKey = (): void => {
      lastKeyAtRef.current = performance.now();
    };
    window.addEventListener('keydown', noteKey, true);
    return () => window.removeEventListener('keydown', noteKey, true);
  }, []);

  useEffect(() => {
    const waiting = openRequests.filter((item) => item.seq > requestsSpokenThroughRef.current);
    if (waiting.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sayOnceKeysRest = (): void => {
      const untilRest = lastKeyAtRef.current + KEYS_AT_REST_MS - performance.now();
      if (untilRest > 0) {
        timer = setTimeout(sayOnceKeysRest, untilRest);
        return;
      }
      requestsSpokenThroughRef.current = Math.max(...waiting.map((item) => item.seq));
      queueRef.current?.announce(
        waiting.map((item) => `${t`Waiting for your approval`}. ${item.title}`),
      );
    };
    sayOnceKeysRest();
    return () => clearTimeout(timer);
  }, [openRequests, t]);

  useEffect(() => {
    const floor = Math.max(replayThroughSeq, spokenThroughRef.current);
    const arrived = notices
      .map((item) => {
        const headline = noticeHeadline(item.text);
        return { seq: item.seq, message: t`${agentName} reported: ${headline}` };
      })
      .concat(
        repliedAtSeq === undefined ? [] : { seq: repliedAtSeq, message: t`${agentName} replied` },
      )
      .filter((item) => item.seq > floor)
      .sort((a, b) => a.seq - b.seq);
    if (arrived.length === 0) return;
    spokenThroughRef.current = arrived[arrived.length - 1]?.seq ?? floor;
    queueRef.current?.announce(arrived.map((item) => item.message));
  }, [notices, repliedAtSeq, agentName, replayThroughSeq, t]);

  return (
    <div
      ref={regionRef}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
      data-testid="agent-thread-warning-announcer"
    />
  );
}

function noticeHeadline(text: string): string {
  return (text.split('\n', 1)[0] ?? '').trim();
}
