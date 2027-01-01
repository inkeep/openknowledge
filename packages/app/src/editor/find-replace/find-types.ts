import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { Selection } from '@tiptap/pm/state';
import type { DiagramLabel, DiagramTexts } from './diagram-text';

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
}

interface FindTextMatch {
  from: number;
  to: number;
  text: string;
  target: 'text';
}

export type FindRenderedText =
  | DiagramLabel
  | { target: 'atom'; text: string; searchPrefixes?: readonly string[] }
  | { target: 'prop'; prop: string; text: string };

export type FindRenderedMatch = FindRenderedText & {
  from: number;
  to: number;
  start: number;
  end: number;
};

export type FindMatchPart = FindTextMatch | FindRenderedMatch;

export type FindInlinePart = Extract<FindMatchPart, { target: 'text' | 'atom' }>;

export type FindMatchRange =
  | FindMatchPart
  | { target: 'mixed'; from: number; to: number; text: string; parts: FindInlinePart[] };

export type FindMatchTarget = FindMatchPart['target'];

export interface FindCommentText {
  threadId: string;
  messageId: string;
  text: string;
}

export interface FindCommentMatch {
  target: 'comment';
  threadId: string;
  messageId: string;
  occurrence: number;
  text: string;
}

export type FindMatch = FindMatchRange | FindCommentMatch;

export function findMatchParts(match: FindMatch): readonly FindMatchPart[] {
  if (match.target === 'comment') return [];
  return match.target === 'mixed' ? match.parts : [match];
}

export type FindNodeText = (node: ProseMirrorNode) => FindRenderedText[];

export interface FindReplacePluginState {
  query: string;
  options: FindOptions;
  activeIndex: number;
  matches: readonly FindMatch[];
  comments: readonly FindCommentText[];
  diagrams?: DiagramTexts;
  pendingDiagram?: Pick<DiagramLabel, 'caption' | 'occurrence'> & { from: number; start: number };
  ownedSelection: Selection | null;
  placedSelection: Selection | null;
}

const DEFAULT_FIND_OPTIONS: FindOptions = {
  caseSensitive: false,
  wholeWord: false,
};

export const EMPTY_FIND_STATE: FindReplacePluginState = {
  query: '',
  options: DEFAULT_FIND_OPTIONS,
  activeIndex: 0,
  matches: [],
  comments: [],
  ownedSelection: null,
  placedSelection: null,
};
