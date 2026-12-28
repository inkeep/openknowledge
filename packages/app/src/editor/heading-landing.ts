import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { type LandingHandle, startLanding } from './landing-controller';
import { revealEditorTarget } from './reveal-editor-target';
import { type NavigationSeam, runScrollNavigation } from './scroll-restore-coordination';

function measureAutoSizedImage(image: HTMLImageElement): number {
  const style = getComputedStyle(image);
  if (
    style.contain !== 'size' ||
    style.containIntrinsicSize !== '300px 150px' ||
    !style.width.endsWith('px')
  ) {
    return 0;
  }

  const width = Number.parseFloat(style.width);
  if (style.boxSizing !== 'border-box') return width;
  return (
    width -
    Number.parseFloat(style.paddingLeft) -
    Number.parseFloat(style.paddingRight) -
    Number.parseFloat(style.borderLeftWidth) -
    Number.parseFloat(style.borderRightWidth)
  );
}

function resumeLazyImage(image: HTMLImageElement, authoredLoading: string): () => void {
  const authoredSizes = image.sizes;
  const width = /^\s*auto\s*(?:,|$)/i.test(authoredSizes) ? measureAutoSizedImage(image) : 0;
  const eagerSizes = `auto, ${width}px`;
  if (width > 0) image.sizes = eagerSizes;
  image.removeAttribute('loading');

  return () => {
    if (!image.hasAttribute('loading')) {
      image.setAttribute('loading', authoredLoading);
    }
    if (width > 0 && image.sizes === eagerSizes) image.sizes = authoredSizes;
  };
}

export function startHeadingLanding(
  documentPath: string,
  target: HTMLElement,
  container: HTMLElement | null,
  contentColumn: HTMLElement,
  seam: Extract<NavigationSeam, 'outline' | 'deep-link' | 'find-match'>,
): { accepted: boolean; landing: LandingHandle | null } {
  const center = seam === 'find-match';
  let landing: LandingHandle | null = null;
  const accepted = runScrollNavigation(documentPath, seam, () => {
    if (!container) {
      revealEditorTarget(target, contentColumn);
      target.scrollIntoView({
        behavior: smoothScrollBehavior(),
        block: center ? 'center' : 'start',
      });
      return;
    }
    const promotedImages = new Map<HTMLImageElement, () => void>();
    const readyToSettle = () => {
      if (!target.isConnected) return false;
      let ready = true;
      for (const media of contentColumn.querySelectorAll('img, .mermaid-rendering')) {
        if ((media.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) {
          continue;
        }
        if (media instanceof HTMLImageElement) {
          if (media.complete) continue;
          const authoredLoading = media.getAttribute('loading');
          if (authoredLoading?.toLowerCase() === 'lazy' && !promotedImages.has(media)) {
            promotedImages.set(media, resumeLazyImage(media, authoredLoading));
          }
        }
        ready = false;
      }
      return ready;
    };

    landing = startLanding({
      documentPath,
      container,
      contentColumn,
      measureTarget: () => {
        if (!target.isConnected) return null;
        if (!target.checkVisibility()) revealEditorTarget(target, contentColumn);
        const rect = target.getBoundingClientRect();
        return {
          top: rect.top - container.getBoundingClientRect().top + container.scrollTop,
          height: rect.height,
        };
      },
      placement: center ? 'center' : 'top',
      intent: 'toggle',
      grade: 'exact',
      landedMode: 'wysiwyg',
      readyToSettle,
      onOutcome: () => {
        for (const restore of promotedImages.values()) restore();
        promotedImages.clear();
      },
    });
    readyToSettle();
  });
  return { accepted, landing };
}
