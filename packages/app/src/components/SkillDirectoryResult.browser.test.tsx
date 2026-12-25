import type { SkillSearchResult } from '@inkeep/openknowledge-core';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SkillBundlePreview } from '@/components/SkillBundlePreview';
import { SkillDirectoryResult } from '@/components/SkillDirectoryResult';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import { clearSkillCardCostCache } from '@/lib/skill-card-cost';

import { refuse, registryListing, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

let sourceCounter = 0;

type RegistryAnswer = () => Promise<ReturnType<typeof registryListing> | Response>;

function answerRegistry(registry: RegistryAnswer): void {
  serveBrain().answer('skillRegistry.get', registry);
}

function result(): SkillSearchResult {
  return {
    id: `acme/skills-${sourceCounter}/writer`,
    name: 'writer',
    source: `acme/skills-${sourceCounter++}`,
    description: 'Listing description, not the skill frontmatter.',
    installs: 1200,
    publisher: null,
  };
}

function previewOk() {
  return registryListing({
    name: 'writer',
    description: 'd'.repeat(200),
    skillMd: `---\nname: writer\ndescription: ${'d'.repeat(200)}\n---\n\nBody`,
    files: [{ relPath: 'references/details.txt', content: 'Explicit bundle contents' }],
  });
}

function renderCard(skill: SkillSearchResult) {
  return render(<SkillDirectoryResult result={skill} addedScopes={[]} onOpen={() => {}} />);
}

function renderPreview(skill: SkillSearchResult) {
  return render(
    <SkillBundlePreview
      source={skill.source}
      name={skill.name}
      subtitle={skill.source}
      tintKey={skill.name}
      headerActions={null}
      headerLine="Explicit preview"
      selectedPath="references/details.txt"
      noPreviewFallback={<p>No bundle loaded</p>}
    />,
  );
}

beforeEach(() => {
  setBrainRuntime(false);
  clearSkillCardCostCache();
});

afterEach(() => {
  cleanup();
  clearSkillCardCostCache();
  __resetBrainRuntimeForTests();
});

describe('SkillDirectoryResult context cost', () => {
  test('browsing cards with a pointer or keyboard spends no preview requests', () => {
    const fetch = vi.fn(async () => previewOk());
    answerRegistry(fetch);
    const onOpen = vi.fn();
    const skills = Array.from({ length: 8 }, (_, index) => ({
      ...result(),
      name: `writer-${index}`,
    }));
    render(
      <ul>
        {skills.map((skill) => (
          <SkillDirectoryResult key={skill.id} result={skill} addedScopes={[]} onOpen={onOpen} />
        ))}
      </ul>,
    );

    const cards = screen.getAllByRole('listitem');
    expect(cards).toHaveLength(8);
    for (const card of cards) {
      fireEvent.mouseEnter(card);
      fireEvent.focus(card);
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByTestId('skill-card-always-on')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View writer-0' }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  test('a successful explicit preview supplies the exact badge without a hover fetch', async () => {
    const fetch = vi.fn(async () => previewOk());
    answerRegistry(fetch);
    const skill = result();
    const card = renderCard(skill);
    expect(screen.queryByTestId('skill-card-always-on')).toBeNull();
    const preview = renderPreview(skill);
    expect(await screen.findByText('Explicit bundle contents')).toBeTruthy();
    preview.unmount();

    fireEvent.focus(screen.getByRole('listitem'));
    expect(screen.getByTestId('skill-card-always-on').textContent).toContain('52');
    card.unmount();
    renderCard(skill);
    expect(screen.getByTestId('skill-card-always-on').textContent).toContain('52');
    fireEvent.mouseEnter(screen.getByRole('listitem'));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each(['rate-limited', 'network'] as const)(
    'a %s explicit preview does not prevent a later successful preview and badge',
    async (failure) => {
      const fetch = vi.fn<RegistryAnswer>();
      if (failure === 'network') fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      else fetch.mockResolvedValueOnce(refuse('TOO_MANY_REQUESTS', 'Registry limit reached.'));
      fetch.mockImplementation(async () => previewOk());
      answerRegistry(fetch);
      const skill = result();
      const first = renderPreview(skill);
      expect(await screen.findByText('No bundle loaded')).toBeTruthy();
      first.unmount();

      renderCard(skill);
      fireEvent.mouseEnter(screen.getByRole('listitem'));
      expect(screen.queryByTestId('skill-card-always-on')).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
      const second = renderPreview(skill);
      expect(await screen.findByText('Explicit bundle contents')).toBeTruthy();
      second.unmount();
      fireEvent.focus(screen.getByRole('listitem'));
      expect(screen.getByTestId('skill-card-always-on').textContent).toContain('52');
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
});
