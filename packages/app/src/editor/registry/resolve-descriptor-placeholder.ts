import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { LucideIcon } from 'lucide-react';
import { getAutoFocusedPropName } from '../utils/editor-strings.ts';
import { resolveIcon } from './icons.ts';
import type { JsxComponentDescriptor } from './types.ts';

const PLACEHOLDER_LABELS: Readonly<Partial<Record<string, MessageDescriptor>>> = {
  img: msg`Add an image`,
  video: msg`Add a video`,
  audio: msg`Add audio`,
  Pdf: msg`Add a PDF`,
  File: msg`Add a file`,
  Embed: msg`Embed a URL`,
  Excalidraw: msg`Add an Excalidraw board`,
  Math: msg`Add math`,
  MermaidFence: msg`Add a Mermaid diagram`,
  Mirror: msg`Add a mirror`,
};

export function shouldRenderPlaceholder(
  descriptor: JsxComponentDescriptor,
  props: Record<string, unknown>,
): boolean {
  if (descriptor.hasChildren) return false;
  const autoFocusName = getAutoFocusedPropName(descriptor.props);
  if (autoFocusName === null) return false;
  return props[autoFocusName] === '';
}

export function resolveDescriptorPlaceholder(descriptor: JsxComponentDescriptor): {
  label: MessageDescriptor | string;
  Icon: LucideIcon;
} {
  const rendered = descriptor.surface === 'compat' ? descriptor.rendersAs : descriptor.name;
  const name = (descriptor.displayName ?? descriptor.name).toLowerCase();
  return {
    label: descriptor.placeholder?.label ?? PLACEHOLDER_LABELS[rendered] ?? msg`Add ${name}`,
    Icon: resolveIcon(descriptor.placeholder?.icon ?? descriptor.icon),
  };
}
