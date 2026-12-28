import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';

export const componentNames: ReadonlyMap<string, MessageDescriptor> = new Map([
  ['Callout', msg`Callout`],
  ['Image', msg`Image`],
  ['Video', msg`Video`],
  ['Audio', msg`Audio`],
  ['File', msg`File`],
  ['Embed', msg`Embed`],
  ['Accordion', msg`Accordion`],
  ['Tabs', msg({ message: 'Tabs', context: 'block that holds several tabs' })],
  ['Tab', msg`Tab`],
  ['Math', msg`Math`],
  ['Mirror', msg`Mirror`],
  ['Mirror Source', msg`Mirror Source`],
  ['Align block', msg`Align block`],
]);

export function usePropertyComponentName(name: string): string {
  const { t } = useLingui();
  const message = componentNames.get(name);
  return message ? t(message) : name;
}

export const propertyNames = new Map<string, MessageDescriptor>([
  ['type', msg`Type`],
  ['title', msg`Title`],
  ['icon', msg`Icon`],
  ['color', msg`Color`],
  ['collapsible', msg`Collapsible`],
  ['defaultOpen', msg`Default Open`],
  ['src', msg`Src`],
  ['alt', msg`Alt`],
  ['width', msg`Width`],
  ['height', msg`Height`],
  ['srcset', msg`Image sources`],
  ['sizes', msg`Sizes`],
  ['loading', msg({ message: 'Loading', context: 'image property' })],
  ['decoding', msg`Decoding`],
  ['fetchpriority', msg`Fetch priority`],
  ['crossorigin', msg`Cross-origin`],
  ['referrerpolicy', msg`Referrer policy`],
  ['align', msg`Align`],
  ['controls', msg`Controls`],
  ['autoplay', msg`Autoplay`],
  ['poster', msg`Poster`],
  ['muted', msg`Muted`],
  ['loop', msg`Loop`],
  ['playsinline', msg`Play inline`],
  ['preload', msg`Preload`],
  ['anchor', msg`Anchor`],
  ['description', msg`Description`],
  ['id', msg`Id`],
  ['name', msg`Name`],
  ['label', msg`Label`],
  ['formula', msg`Formula`],
  ['target', msg`Target`],
  ['alias', msg`Alias`],
]);

export const propertyChoices = new Map<string, MessageDescriptor>([
  ['note', msg`Note`],
  ['tip', msg`Tip`],
  ['important', msg`Important`],
  ['warning', msg`Warning`],
  ['caution', msg`Caution`],
  ['abstract', msg`Abstract`],
  ['info', msg`Info`],
  ['todo', msg`To do`],
  ['success', msg`Success`],
  ['question', msg`Question`],
  ['failure', msg`Failure`],
  ['danger', msg`Danger`],
  ['bug', msg`Bug`],
  ['example', msg`Example`],
  ['quote', msg`Quote`],
  ['eager', msg`eager`],
  ['lazy', msg`lazy`],
  ['sync', msg`sync`],
  ['async', msg`async`],
  ['auto', msg`auto`],
  ['high', msg`high`],
  ['low', msg`low`],
  ['anonymous', msg`anonymous`],
  ['use-credentials', msg`use-credentials`],
  ['none', msg`none`],
  ['metadata', msg`metadata`],
  ['left', msg`left`],
  ['right', msg`right`],
  ['center', msg`center`],
  ['justify', msg`justify`],
]);
