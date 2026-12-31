import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { hasTextDocumentExtension } from '@inkeep/openknowledge-core/constants/upload';
import {
  type BrainSearchCorpus,
  type BrainSearchDocument,
  brainSearchNameWords,
  searchBrainCorpus,
} from '@inkeep/openknowledge-core/search/brain-search';
import { nameKey } from '@/lib/name-key';

function words(text: string) {
  return brainSearchNameWords(nameKey(text).replace(/[-_]/g, ' '));
}

function initials(tokens: readonly string[]) {
  return tokens.map((word) => Array.from(word)[0]).join('');
}

interface NamedEntry {
  title?: string;
  path: string;
  name: string;
  bodyIndexed?: boolean;
}

function nameWords({ name, title = name, path }: NamedEntry, file: boolean) {
  const stem =
    file || hasTextDocumentExtension(name) ? name.replace(/\.[^.]+$/, '') : fileNameTitle(name);
  const base = words(stem);
  const label = title === name || title === stem ? base : words(title);
  return {
    initials: [initials(label), initials(base)],
    name: label === base ? base : [...label, ...base],
    folders: words(path.slice(0, path.lastIndexOf('/') + 1)),
  };
}

const indexed = new WeakMap<BrainSearchDocument, ReturnType<typeof nameWords>>();

function documentWords(document: BrainSearchDocument) {
  let entry = indexed.get(document);
  if (!entry) {
    entry = nameWords(document, document.kind === 'file');
    indexed.set(document, entry);
  }
  return entry;
}

function transpositions(term: string) {
  const swaps = new Set<string>();
  if (term.length < 5 || term.length > 32 || !/^\p{L}+$/u.test(term)) return swaps;
  const letters = Array.from(term);
  for (let i = 1; i < letters.length; i++) {
    if (letters[i] === letters[i - 1]) continue;
    const copy = letters.slice();
    [copy[i - 1], copy[i]] = [letters[i], letters[i - 1]];
    swaps.add(copy.join(''));
  }
  return swaps;
}

function wordQuery(query: string) {
  const key = nameKey(query);
  const terms = words(key);
  const swaps = terms.map(transpositions);
  return (entry: ReturnType<typeof nameWords>) => {
    let slip = false;
    let named = false;
    let complete = true;
    for (const [i, term] of terms.entries()) {
      if (entry.name.includes(term)) {
        named = true;
      } else if (entry.name.some((word) => word.startsWith(term))) {
        named = true;
        complete = false;
      } else if (key.length >= 3 && entry.initials.includes(key)) {
        return 'initials';
      } else if (entry.folders.some((word) => word.startsWith(term))) {
        complete = false;
      } else if (!slip && swaps[i].size && entry.name.some((word) => swaps[i].has(word))) {
        slip = true;
        named = true;
      } else return undefined;
    }
    if (!named) return undefined;
    if (slip) return 'swap';
    return complete ? 'whole' : 'prefix';
  };
}

export function nameWordMatcher(query: string) {
  const match = wordQuery(query);
  return (entry: NamedEntry) => match(nameWords(entry, entry.bodyIndexed === false));
}

const LETTERS = /^[\p{L}\p{M}]+$/u;
const SYLLABLES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WITHOUT_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function standsIn(word: string, term: string) {
  if (!LETTERS.test(term)) return false;
  const { length } = Array.from(term);
  if (length >= (SYLLABLES.test(term) ? 2 : 4)) return word.includes(term);
  return length === 3 && word.endsWith(term);
}

export function nameHolds(query: string, entry: NamedEntry) {
  const { name, folders } = nameWords(entry, entry.bodyIndexed === false);
  const terms = words(query);
  const isInName = (term: string) =>
    name.some((word) => word.startsWith(term) || standsIn(word, term));
  const beginsFolder = (term: string) => folders.some((word) => word.startsWith(term));
  return (
    (WITHOUT_SPACES.test(query) && standsIn(name.join(''), terms.join(''))) ||
    (terms.some(isInName) && terms.every((term) => isInName(term) || beginsFolder(term)))
  );
}

export function searchNames(
  corpus: BrainSearchCorpus,
  query: string,
  options: { intent: 'omnibar' | 'autocomplete'; limit: number },
) {
  const match =
    query.length >= 3 && /^[\p{L}\p{M}\p{N}\s]+$/u.test(query) ? wordQuery(query) : undefined;
  return searchBrainCorpus(corpus, query, {
    ...options,
    scopes: ['page', 'folder', 'file'],
    matchName: (document) => match?.(documentWords(document)),
  });
}
