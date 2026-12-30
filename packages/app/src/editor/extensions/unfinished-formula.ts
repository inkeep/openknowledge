import type { Node } from '@tiptap/pm/model';
import { PluginKey } from '@tiptap/pm/state';

export const unfinishedFormula = new PluginKey<Node | null>('unfinishedFormula');
