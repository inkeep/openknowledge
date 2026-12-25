import type { SkillPreview } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { refuse, registryListing, serveBrain } from '@/test-utils/brain-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillBundlePreview } from './SkillBundlePreview';

type PreviewResult = ({ ok: true } & SkillPreview) | { ok: false; error: string };

afterEach(() => {
  cleanup();
});

let sourceCounter = 0;
function renderPreview(
  result: PreviewResult,
  props: Partial<Parameters<typeof SkillBundlePreview>[0]> = {},
) {
  serveBrain().answer('skillRegistry.get', () =>
    result.ok ? registryListing(result) : refuse('SERVICE_UNAVAILABLE', result.error),
  );
  return renderWithI18n(
    <SkillBundlePreview
      source={`acme/test-source-${sourceCounter++}`}
      name="sk"
      subtitle="acme/sk"
      tintKey="sk"
      headerActions={null}
      headerLine="preview"
      {...props}
    />,
  );
}

function ok(overrides: Partial<SkillPreview>): { ok: true } & SkillPreview {
  return {
    ok: true,
    name: 'sk',
    description: null,
    skillMd: '',
    files: [],
    ...overrides,
  };
}

describe('SkillBundlePreview tokens row', () => {
  test('prices the three tiers from the fetched payload, excluding non-readable files', async () => {
    const cost = await renderPreviewCost(
      ok({
        name: 'demo',
        description: 'x'.repeat(36),
        skillMd: 'b'.repeat(800),
        files: [
          { relPath: 'references/a.md', content: 'y'.repeat(1200) },
          { relPath: 'scripts/run.sh', content: 'z'.repeat(4000) },
        ],
      }),
    );
    expect(cost.textContent).toContain('10');
    expect(cost.textContent).toContain('200');
    expect(cost.textContent).toContain('300');
    expect(cost.textContent).toContain('description');
    expect(cost.textContent).toContain('SKILL.md');
    expect(cost.textContent).toContain('other');
    expect(cost.textContent).not.toContain('1.3k');
  });
});

describe('SkillBundlePreview degradation', () => {
  test('omits the tokens row and shows the fallback when the fetch fails', async () => {
    renderPreview(
      { ok: false, error: 'clone failed' },
      { noPreviewFallback: <div data-testid="og-card">no preview</div> },
    );
    expect(await screen.findByTestId('og-card')).toBeTruthy();
    expect(screen.queryByTestId('skill-cost-value')).toBeNull();
  });
});

async function renderPreviewCost(
  result: PreviewResult,
  props: Partial<Parameters<typeof SkillBundlePreview>[0]> = {},
) {
  renderPreview(result, props);
  return screen.findByTestId('skill-cost-value');
}
