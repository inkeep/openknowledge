import type { parseMermaidToExcalidraw as convert } from '@excalidraw/mermaid-to-excalidraw';
import { t } from '@lingui/core/macro';
import { chunkLoadCopy } from './chunk-load-copy';
import { createRetryingLoader } from './retrying-loader';
import { showStaleChunkToast } from './stale-chunk-toast';
import { toast, toastId } from './toast';

const NOTICE_KEY = 'diagram-converter';
const NOTICE = toastId(NOTICE_KEY);
const LOADING_NOTICE_DELAY_MS = 400;

const loadConverter = createRetryingLoader(async () => {
  const slow = setTimeout(
    () =>
      toast.show({
        id: NOTICE,
        title: t`Loading diagram converter`,
        leading: 'spinner',
        lifetime: { kind: 'loading' },
      }),
    LOADING_NOTICE_DELAY_MS,
  );
  try {
    const converter = await import('@excalidraw/mermaid-to-excalidraw');
    toast.clear(NOTICE);
    return converter;
  } catch (error) {
    toast.clear(NOTICE);
    const { title, summary } = chunkLoadCopy();
    const description = navigator.onLine ? summary : t`Check your connection and try again.`;
    if (navigator.onLine)
      showStaleChunkToast({ id: NOTICE_KEY, title, description, reloadLabel: t`Reload` });
    else toast.show({ id: NOTICE, title, description, tone: 'error' });
    throw new Error(`${title}. ${description}`, { cause: error });
  } finally {
    clearTimeout(slow);
  }
});

export const parseMermaidToExcalidraw: typeof convert = async (...args) =>
  (await loadConverter()).parseMermaidToExcalidraw(...args);

// UPSTREAM(@excalidraw/excalidraw@0.18.0-abeeaeb): its dialog calls every definition invalid until its own import of this module settles, so that import is settled while the drawing opens
void import('./excalidraw-mermaid').catch(() => {});
