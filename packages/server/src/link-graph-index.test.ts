import { expect, test } from 'vitest';
import { LinkGraphIndex } from './link-graph-index.ts';

test('basename fallbacks follow the live inventory without exposing global skill references', () => {
  const graph = new LinkGraphIndex({});
  const global = '__skill__/global/demo/references/Plan.md';
  graph.registerGlobalSkillBundleNode(global);
  graph.updateDocument('notes/Plan.mdx', []);
  graph.updateDocumentFromMarkdown('source.md', '[[Plan.md]]');
  graph.updateDocumentFromMarkdown('explicit.md', `[[${global}]]`);
  expect(graph.getForwardLinks('explicit.md')).toEqual([global]);
  expect(graph.getForwardLinks('source.md')).toEqual(['Plan.md']);

  graph.updateDocument('z/Plan.md', []);
  graph.updateDocument('team/Plan.md', []);
  expect(graph.getForwardLinks('source.md')).toEqual(['team/Plan.md']);
  graph.deleteDocument('team/Plan.md');
  expect(graph.getForwardLinks('source.md')).toEqual(['z/Plan.md']);
  graph.deleteDocument('notes/Plan.mdx');
  expect(graph.getForwardLinks('source.md')).toEqual(['z/Plan.md']);
  graph.deleteDocument('z/Plan.md');
  expect(graph.getForwardLinks('source.md')).toEqual(['Plan.md']);
  graph.updateDocument('new/Plan.md', []);
  expect(graph.getForwardLinks('source.md')).toEqual(['new/Plan.md']);
});

test('path slug collisions track changes to the winner and normalized alternatives', () => {
  const graph = new LinkGraphIndex({});
  graph.updateDocument('A/Café.mdx', []);
  graph.updateDocument('a/cafe.MD', []);
  graph.updateDocumentFromMarkdown('source.md', '[[a/CAFE.md]]');
  expect(graph.getForwardLinks('source.md')).toEqual(['a/cafe.MD']);
  graph.updateDocument('a/Cafe\u0301.md', []);
  expect(graph.getForwardLinks('source.md')).toEqual(['a/Cafe\u0301.md']);
  graph.deleteDocument('A/Café.mdx');
  expect(graph.getForwardLinks('source.md')).toEqual(['a/Cafe\u0301.md']);
  graph.deleteDocument('a/Cafe\u0301.md');
  expect(graph.getForwardLinks('source.md')).toEqual(['a/cafe.MD']);
  graph.deleteDocument('a/cafe.MD');
  expect(graph.getForwardLinks('source.md')).toEqual(['a/CAFE.md']);
});
