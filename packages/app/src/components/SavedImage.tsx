import type { ComponentProps, ReactNode } from 'react';
import { LoadingImage } from '@/components/ui/loading-image';
import { useSavedCopy } from '@/editor/components/asset-render-source';

export function SavedImage({
  href,
  whileShown,
  unavailable,
  imageProps,
}: {
  href: string;
  whileShown: AbortSignal;
  unavailable: ReactNode;
  imageProps: ComponentProps<typeof LoadingImage>;
}) {
  const { src, fail } = useSavedCopy(href, whileShown);
  if (src === null) return unavailable;
  return (
    <LoadingImage
      {...imageProps}
      src={src}
      awaitingSource={src === undefined}
      onUndisplayable={fail}
    />
  );
}
