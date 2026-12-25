import { EDITOR_LABELS } from '@inkeep/openknowledge-core/constants/editors';
import { SkillUserTargetEditorSchema } from '@inkeep/openknowledge-core/skill-targets/schema';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { AgentBrandIcon } from '@/components/AgentIconCluster';

test.each(SkillUserTargetEditorSchema.options)(
  'a skill installed for %s shows the mark of that tool, by name',
  (host) => {
    expect(renderToStaticMarkup(createElement(AgentBrandIcon, { host }))).toContain(
      `<title>${EDITOR_LABELS[host]} icon</title>`,
    );
  },
);

test('a skill in the shared .agents folder shows a mark too', () => {
  expect(renderToStaticMarkup(createElement(AgentBrandIcon, { host: 'agents' }))).toContain('<svg');
});
