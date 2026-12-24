'use client';

import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';
import { PREVIEW_HEIGHT_MESSAGE, PREVIEW_THEME_MESSAGE } from '@/lib/html-preview-protocol';
import { reserveMeasuredHeight } from '@/lib/html-preview-reservation';

interface PreviewProps {
  id: string;
  reserve: string;
}

export function isPreviewHeightMessage(
  event: Pick<MessageEvent<unknown>, 'data' | 'origin' | 'source'>,
  frame: Window | null | undefined,
): event is MessageEvent<{
  type: typeof PREVIEW_HEIGHT_MESSAGE;
  width?: unknown;
  height?: unknown;
}> {
  return (
    frame != null &&
    event.origin === 'null' &&
    event.source === frame &&
    typeof event.data === 'object' &&
    event.data !== null &&
    'type' in event.data &&
    event.data.type === PREVIEW_HEIGHT_MESSAGE
  );
}

export function HtmlPreview({ id, reserve }: PreviewProps) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid HTML preview id');
  return <PreviewFrame key={id} id={id} reserve={reserve} />;
}

function PreviewFrame({ id, reserve }: PreviewProps) {
  const { resolvedTheme } = useTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [frameLoaded, setFrameLoaded] = useState(false);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const reserveHeight = reserveMeasuredHeight(frame);

    const onMessage = (event: MessageEvent) => {
      if (!isPreviewHeightMessage(event, frame.contentWindow)) return;
      setFrameLoaded(true);
      reserveHeight(event.data);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!frameLoaded) return;
    frameRef.current?.contentWindow?.postMessage(
      { type: PREVIEW_THEME_MESSAGE, theme: resolvedTheme },
      '*',
    );
  }, [frameLoaded, resolvedTheme]);

  return (
    <div className="@container not-prose my-5 overflow-hidden rounded-2xl border border-fd-border bg-fd-card shadow-sm">
      <iframe
        ref={frameRef}
        title="Interactive preview"
        sandbox="allow-scripts"
        className={`w-full ${reserve}`}
        src={`/html-preview/${id}`}
        onLoad={() => setFrameLoaded(true)}
      />
    </div>
  );
}
