import { builtInComponents } from '@inkeep/openknowledge-core';
import { Box } from 'lucide-react';
import { expect, test } from 'vitest';
import { getDescriptor } from './index.ts';
import {
  resolveDescriptorPlaceholder,
  shouldRenderPlaceholder,
} from './resolve-descriptor-placeholder.ts';

test.each([
  ['img', { src: '' }, true],
  ['video', { src: '' }, true],
  ['audio', { src: '' }, true],
  ['img', { src: '/p.png' }, false],
  ['img', { src: '/p.png', alt: '' }, false],
  ['img', { src: undefined }, false],
  ['Callout', { title: '' }, false],
  ['Accordion', { title: '' }, false],
  ['Tab', { label: '' }, false],
  ['NotOneOfOurs', {}, false],
])('%s written with %j asks for its content: %s', (name, props, asks) => {
  expect(shouldRenderPlaceholder(getDescriptor(name), props)).toBe(asks);
});

test.each([
  ['img', 'Add an image'],
  ['video', 'Add a video'],
  ['audio', 'Add audio'],
  ['Math', 'Add math'],
])('%s asks with "%s"', (name, label) => {
  expect(resolveDescriptorPlaceholder(getDescriptor(name)).label).toBe(label);
});

test('every built-in component has an icon of its own', () => {
  const plain = builtInComponents
    .filter(({ icon }) => icon !== undefined)
    .filter(({ name }) => resolveDescriptorPlaceholder(getDescriptor(name)).Icon === Box)
    .map(({ name }) => name);
  expect(plain).toEqual([]);
});
