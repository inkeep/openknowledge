import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const { useSkillOriginMock } = vi.hoisted(() => ({
  useSkillOriginMock: vi.fn<typeof import('@/hooks/use-skill-origin').useSkillOrigin>(),
}));
vi.mock('@/hooks/use-skill-origin', () => ({
  useSkillOrigin: useSkillOriginMock,
}));

vi.mock('@/components/SkillEditorActions', () => ({
  SkillEditorActions: ({ showNewFile }: { showNewFile?: boolean }) => (
    <div data-testid="install-control" data-show-new-file={String(showNewFile)} />
  ),
}));

import type { useSkillOrigin } from '@/hooks/use-skill-origin';
import { BuiltinHeaderActions } from './SkillPreviewTab';

type OriginState = ReturnType<typeof useSkillOrigin>;

function mockOrigin(overrides: Partial<OriginState> = {}): void {
  const state: OriginState = {
    origin: {
      source: 'inkeep/open-knowledge-skills',
      publisher: null,
      skill: null,
      importedAt: '2026-07-30T00:00:00.000Z',
      autoUpdate: null,
    },
    github: 'https://github.com/inkeep/open-knowledge-skills',
    displaySource: 'inkeep/open-knowledge-skills',
    importedTitle: null,
    modified: false,
    revertable: false,
    updatable: false,
    ...overrides,
  };
  useSkillOriginMock.mockImplementation(({ scope, name }) =>
    scope === 'project' && name === 'openknowledge'
      ? state
      : { ...state, origin: null, github: null },
  );
}

afterEach(() => {
  cleanup();
  useSkillOriginMock.mockReset();
});

describe('BuiltinHeaderActions', () => {
  test('still offers the install control when provenance has not resolved', () => {
    mockOrigin({ origin: null, github: null });
    render(<BuiltinHeaderActions scope="global" name="x" />);
    expect(screen.getByTestId('install-control')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: /update/i })).toBeNull();
  });

  test('omits the link when no source URL resolves', () => {
    mockOrigin({ github: null });
    render(<BuiltinHeaderActions scope="project" name="openknowledge" />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByTestId('install-control')).toBeTruthy();
  });

  test('an up-to-date skill offers Install and a source link without New file or Update', () => {
    mockOrigin();
    render(<BuiltinHeaderActions scope="project" name="openknowledge" />);
    expect(screen.getByTestId('install-control').getAttribute('data-show-new-file')).toBe('false');
    expect(screen.getByRole('link').getAttribute('href')).toBe(
      'https://github.com/inkeep/open-knowledge-skills',
    );
    expect(screen.queryByRole('button', { name: /update/i })).toBeNull();
  });
});
