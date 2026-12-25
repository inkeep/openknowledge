'use client';

import { Image } from 'fumadocs-core/framework';
import type { ImageZoomProps } from 'fumadocs-ui/components/image-zoom';
import dynamic from 'next/dynamic';

const ImageZoom = dynamic<ImageZoomProps>(() =>
  import('fumadocs-ui/components/image-zoom').then(
    (module) => module.ImageZoom,
    () => Image,
  ),
);

export function DocsImage(props: ImageZoomProps) {
  return <ImageZoom sizes="(max-width: 768px) 100vw, (max-width: 1200px) 70vw, 900px" {...props} />;
}
