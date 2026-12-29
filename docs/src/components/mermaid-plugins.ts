import { handDrawn } from '@mermaid-js/plugin-hand-drawn';
import { icons } from '@mermaid-js/plugin-icons';
import { math } from '@mermaid-js/plugin-math';
import type { Mermaid } from 'mermaid';

const solid = () => import('@iconify-json/fa6-solid/icons.json').then((pack) => pack.default);

export function registerMermaidPlugins(mermaid: Mermaid): Promise<void> {
  mermaid.registerIconPacks([
    { name: 'fa', loader: solid },
    { name: 'fas', loader: solid },
    {
      name: 'far',
      loader: () => import('@iconify-json/fa6-regular/icons.json').then((pack) => pack.default),
    },
    {
      name: 'fab',
      loader: () => import('@iconify-json/fa6-brands/icons.json').then((pack) => pack.default),
    },
  ]);
  return mermaid.registerPlugins([math, handDrawn, icons]);
}
