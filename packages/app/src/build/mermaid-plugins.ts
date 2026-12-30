import { handDrawn } from '@mermaid-js/plugin-hand-drawn';
import { icons } from '@mermaid-js/plugin-icons';
import { math } from '@mermaid-js/plugin-math';
import type { ExtensionPlugin, Mermaid } from 'mermaid';

const solid = () => import('@iconify-json/fa7-solid/icons.json').then((pack) => pack.default);

const blank = { width: 0, height: 0, baseline: 0, node: { tag: 'g' } } as const;

const iconsOrOnlyTheirWords: typeof icons = {
  ...icons,
  inline: icons.inline?.map((label) => ({
    ...label,
    box: (name, request) => {
      const { size } = request.font;
      const icon = label.box(name, { ...request, font: { ...request.font, size: 1.25 * size } });
      if (icon) return { ...icon, height: 1.125 * size, baseline: size };
      const pack = name.slice(0, name.indexOf(':'));
      return request.iconPacks?.state(pack) === 'failed' ? undefined : blank;
    },
  })),
};

const labelsWithoutComments: typeof icons = {
  id: 'labels-without-comments',
  inline: [{ pattern: /<!--[\s\S]*?(?:-->|$)/, box: () => blank }],
};

const WEB_ADDRESS = /^https?:/i;

const diagramLinks: ExtensionPlugin = {
  id: 'diagram-links',
  postRender(tree) {
    for (const link of tree.find({ tag: 'a' })) {
      const isLeftOpen = tree.getAttr(link, 'target') === undefined;
      if (isLeftOpen && WEB_ADDRESS.test(tree.getAttr(link, 'href') ?? ''))
        tree.setAttr(link, 'target', '_blank');
    }
  },
};

export function registerMermaidPlugins(mermaid: Mermaid): Promise<void> {
  mermaid.registerIconPacks([
    { name: 'fa', loader: solid },
    { name: 'fas', loader: solid },
    {
      name: 'far',
      loader: () => import('@iconify-json/fa7-regular/icons.json').then((pack) => pack.default),
    },
    {
      name: 'fab',
      loader: () => import('@iconify-json/fa7-brands/icons.json').then((pack) => pack.default),
    },
  ]);
  return mermaid.registerPlugins([
    math,
    handDrawn,
    iconsOrOnlyTheirWords,
    labelsWithoutComments,
    diagramLinks,
  ]);
}
