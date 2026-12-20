import { describe, expect, it } from 'vitest';
import { BACKGROUND_COPY_TEMPLATES, backgroundCopy, MENU_COPY } from './copy.ts';

describe('backgroundCopy', () => {
  it('declares exactly the placeholders each template uses', () => {
    for (const [name, template] of Object.entries(BACKGROUND_COPY_TEMPLATES)) {
      const used = [...template.text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(used, name).toEqual(Object.keys(template.params).sort());
    }
  });

  it('fills every placeholder of a template', () => {
    expect(backgroundCopy('quitFailedTitle', { product: 'OpenKnowledge Cloud' })).toBe(
      'Couldn’t quit OpenKnowledge Cloud',
    );
    expect(backgroundCopy('rowLine', { label: 'Team KB', detail: 'In sync' })).toBe(
      'Team KB · In sync',
    );
  });
});

describe('the update alert', () => {
  it.each([
    [['Product Roadmap'], 'Sync paused for Product Roadmap'],
    [['Design', 'Roadmap'], 'Sync paused for Design and Roadmap'],
    [['Design', 'Handbook', 'Roadmap'], 'Sync paused for Design and 2 more brains'],
    [['A', 'B', 'C', 'D', 'E'], 'Sync paused for A and 4 more brains'],
  ] as const)('names %j, says what to do and that nothing is lost', (brains, title) => {
    expect(MENU_COPY.updateAlert(brains, 'OpenKnowledge', 'this Mac')).toEqual({
      title,
      body: 'Update OpenKnowledge to resume syncing. Your changes are still on this Mac.',
    });
  });

  it('shows a name that would reorder the sentence as plain characters', () => {
    const { title } = MENU_COPY.updateAlert(
      ['plan\u202Egnp', 'b\u202Ea'],
      'OpenKnowledge',
      'this Mac',
    );
    expect(title).not.toContain('\u202E');
    expect(title).toMatch(/^Sync paused for plan.+gnp and b.+a$/);
  });
});
