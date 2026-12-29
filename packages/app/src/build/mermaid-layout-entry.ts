import '../lib/zod-jitless';
import { parseMermaidToExcalidraw } from '@excalidraw/mermaid-to-excalidraw';
import mermaid from 'mermaid';
import { registerMermaidPlugins } from './mermaid-plugins';

export type LayoutScript = HTMLScriptElement & {
  renderer?: typeof mermaid;
  ready?: Promise<void>;
  convert?: typeof parseMermaidToExcalidraw;
};

mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
const script: LayoutScript | SVGScriptElement | null = document.currentScript;
if (script instanceof HTMLScriptElement) {
  script.renderer = mermaid;
  script.ready = registerMermaidPlugins(mermaid);
  script.convert = parseMermaidToExcalidraw;
}
