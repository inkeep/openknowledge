import { markdown } from '@codemirror/lang-markdown';
import type { Compartment, Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import type * as Y from 'yjs';
import { pastedAddressLinksWords } from '../clipboard/address-over-words';
import { codeLanguages } from '../markdown-code-languages';
import { createAgentFlashSourceExtension } from '../plugins/agent-flash-source';
import { createMdLinkSourceExtension } from '../plugins/md-link-source';
import { createWikiLinkSourceExtension } from '../plugins/wiki-link-source';
import { okCmTheme } from './cm-theme';
import { markdownWithComponents } from './component-text';
import { htmlInMarkdown } from './html-as-typed';
import { leaveMarkdownList } from './leave-markdown-list';

export const darkTheme: Extension = okCmTheme({ dark: true });
export const lightTheme: Extension = okCmTheme({ dark: false });

interface NestedCMOptions {
  themeCompartment: Compartment;
  resolvedTheme: string | undefined;
  ydoc?: Y.Doc;
  wordWrapCompartment: Compartment;
  wordWrap: boolean;
  extraKeymaps?: Extension;
  currentPath?: string | null;
  opensFileUrlLinks?: boolean;
}

export function createNestedCMExtensions(options: NestedCMOptions): Extension[] {
  const { themeCompartment, resolvedTheme, ydoc } = options;
  const theme = resolvedTheme === 'dark' ? darkTheme : lightTheme;

  return [
    leaveMarkdownList,
    markdown({
      base: markdownWithComponents,
      extensions: [GFM],
      codeLanguages,
      htmlTagLanguage: htmlInMarkdown,
      pasteURLAsLink: false,
    }),
    pastedAddressLinksWords,
    createWikiLinkSourceExtension(options.currentPath ?? null),
    createMdLinkSourceExtension({ opensFileUrlLinks: options.opensFileUrlLinks }),
    ...(ydoc ? [createAgentFlashSourceExtension(ydoc)] : []),
    themeCompartment.of(theme),
    options.wordWrapCompartment.of(options.wordWrap ? EditorView.lineWrapping : []),
    ...(options.extraKeymaps ? [options.extraKeymaps] : []),
  ];
}
