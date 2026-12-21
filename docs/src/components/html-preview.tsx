'use client';

import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';
import { PREVIEW_HEIGHT_MESSAGE, PREVIEW_THEME_MESSAGE } from '@/lib/html-preview-protocol';

const MAX_PREVIEW_HEIGHT_PX = 5000;
const WIDTH_ROUNDING_PX = 1;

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
    let width = frame.clientWidth;
    let closestOffset = Number.POSITIVE_INFINITY;

    const onMessage = (event: MessageEvent) => {
      if (!isPreviewHeightMessage(event, frame.contentWindow)) return;
      setFrameLoaded(true);
      const { height, width: measuredWidth } = event.data;
      if (
        typeof measuredWidth !== 'number' ||
        Math.abs(measuredWidth - frame.clientWidth) > WIDTH_ROUNDING_PX ||
        typeof height !== 'number' ||
        !Number.isFinite(height) ||
        height <= 0
      )
        return;
      if (width !== frame.clientWidth) {
        width = frame.clientWidth;
        closestOffset = Number.POSITIVE_INFINITY;
        frame.style.minHeight = '';
      }
      const offset = Math.abs(measuredWidth - width);
      if (offset > closestOffset) return;
      if (offset < closestOffset) {
        closestOffset = offset;
        frame.style.minHeight = '';
      }
      const measured = Math.min(Math.ceil(height), MAX_PREVIEW_HEIGHT_PX);
      if (measured > frame.clientHeight) frame.style.minHeight = `${measured}px`;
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
