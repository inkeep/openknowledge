import type { AdvancedOptions } from 'fumadocs-core/search/server';

export type SearchHit = [id: number, score: number, record: Record<string, unknown>];

export function compareLabels(query = '') {
  const typed = query.trim().toLowerCase();
  const topic = typed.replace(/^how (?:do i|to) |\?$/g, '');

  function rank([, , { type, content }]: SearchHit) {
    if ((type !== 'page' && type !== 'heading') || typeof content !== 'string') return 0;
    const label = content.toLowerCase();
    if (label === typed) return 2;
    if (type === 'heading') return 0;
    if (label === topic) return 2;
    return topic.length > 2 && label.split(/\s+/).includes(topic) ? 1 : 0;
  }

  return (a: SearchHit, b: SearchHit) => rank(b) - rank(a) || b[1] - a[1] || a[0] - b[0];
}

export const labelRanking: NonNullable<AdvancedOptions['plugins']>[number] = {
  name: 'label-ranking',
  beforeSearch(_, params) {
    if (params.mode !== 'fulltext' || params.sortBy) return;
    params.sortBy = compareLabels(params.term);
  },
};
