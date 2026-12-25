import { createRegistry } from '@inkeep/openknowledge-core/registry';
import type { Node } from '@tiptap/pm/model';

const registry = createRegistry();

export interface ComponentText {
  readonly prop: string;
  readonly text: string;
}

export function componentTexts({ attrs: { componentName, props } }: Node): ComponentText[] {
  const values: Record<string, unknown> = props ?? {};
  return registry.getOrWildcard(String(componentName)).props.flatMap((prop) => {
    const text = prop.type === 'string' && prop.shownAsText ? values[prop.name] : undefined;
    return typeof text === 'string' && text ? [{ prop: prop.name, text }] : [];
  });
}
