import { useLingui } from '@lingui/react/macro';
import { createContext } from 'react';
import { WAITING_TO_UPLOAD_MESSAGE } from '@/components/file-status-copy';
import { OPT_OUT_ATTR } from '../clipboard/clipboard-sanitize';

export interface ImagePreview {
  readonly setFrame?: (element: HTMLSpanElement | null) => void;
  readonly size?: { readonly width: number; readonly height: number };
  readonly objectUrl: string;
  readonly url: string | null;
  readonly waiting: boolean;
  readonly dismiss: () => void;
}

export const PropImagePreviewContext = createContext<ImagePreview | null>(null);

export function PropImagePreview({ preview }: { preview: ImagePreview }) {
  const { t, i18n } = useLingui();
  const status =
    preview.url !== null
      ? t`Loading image`
      : preview.waiting
        ? i18n._(WAITING_TO_UPLOAD_MESSAGE)
        : t`Uploading`;
  return (
    <span
      ref={(element) => preview.setFrame?.(element)}
      {...{ [OPT_OUT_ATTR]: 'true' }}
      contentEditable={false}
      className="absolute inset-0 z-10 flex select-none items-center justify-center overflow-hidden rounded-md bg-background"
    >
      <img
        src={preview.objectUrl}
        alt=""
        draggable={false}
        className="my-0! size-auto! max-h-full! max-w-full! object-contain"
        onError={preview.dismiss}
      />
      <span
        role="status"
        aria-label={status}
        className="absolute bottom-1 left-1 rounded bg-popover px-2 py-1 text-xs text-popover-foreground shadow-sm"
      >
        {status}
      </span>
    </span>
  );
}

export function StandaloneImagePreview({ preview }: { preview: ImagePreview }) {
  return (
    <span className="relative inline-block h-32 w-56 max-w-full align-bottom" style={preview.size}>
      <PropImagePreview preview={preview} />
    </span>
  );
}
