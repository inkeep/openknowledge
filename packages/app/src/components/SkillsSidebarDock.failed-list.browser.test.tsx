import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import {
  type BrainStandIn,
  refuse,
  serveBrain,
  settleRequests,
  skillsPage,
} from '@/test-utils/brain-stand-in.test-helper';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    openTarget: () => {},
    activePath: null,
    activeTarget: null,
    openTabs: [],
    activateTab: () => {},
  }),
}));
const { ExternalHandoffGateProvider } = await import('@/components/handoff/ExternalHandoffGate');
const { bindBrowserBrainPrincipal, setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { switchBrainScope } = await import('@/lib/brain-scope');
const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { emitDocumentsChanged } = await import('@/lib/documents-events');
const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  setBrainRuntime(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem('ok-skills-dock-expanded-v1');
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  setBrainRuntime(false);
});

async function openDock() {
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
  renderWithI18n(
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': true }}>
      <ExternalHandoffGateProvider>
        <SkillsSidebarDock />
      </ExternalHandoffGateProvider>
    </PersonalSettingsTestProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: /Skills Studio/ }));
}

function countRemovals(selector: string) {
  let removed = 0;
  const watcher = new MutationObserver((records) => {
    for (const { removedNodes } of records)
      for (const node of removedNodes)
        if (node instanceof HTMLElement && (node.matches(selector) || node.querySelector(selector)))
          removed += 1;
  });
  watcher.observe(document.body, { childList: true, subtree: true });
  return () => {
    watcher.disconnect();
    return removed;
  };
}

async function saveThreePages(brain: BrainStandIn) {
  const lists = () => brain.sent('brains.skills.list').length;
  for (let save = 0; save < 3; save += 1) {
    const before = lists();
    act(() => emitDocumentsChanged(['files']));
    await vi.waitFor(() => expect(lists()).toBeGreaterThan(before), { timeout: 4000 });
    await act(settleRequests);
  }
}

test('the actions of an empty Skills list stay put while pages are saved', async () => {
  const brain = serveBrain();
  const globalSkills = Promise.withResolvers<ReturnType<typeof skillsPage>>();
  serveDeviceSkills().answerLocal('device.skills.list', () => globalSkills.promise);
  await openDock();
  await pause(1000);
  expect(screen.queryByTestId('skills-empty-state'), 'said before Global was read').toBeNull();
  globalSkills.resolve(skillsPage([]));
  await screen.findByTestId('skills-empty-state', {}, { timeout: 8000 });
  await pause(1000);
  const removals = countRemovals('[data-testid="skills-empty-state"]');
  await saveThreePages(brain);
  expect(removals()).toBe(0);
}, 20_000);

test('the notice that Global skills did not load, and the way to a first skill, stay put while pages are saved', async () => {
  const brain = serveBrain();
  serveDeviceSkills().answerLocal('device.skills.list', () =>
    refuse('INTERNAL_SERVER_ERROR', 'Unreadable.'),
  );
  await openDock();
  await screen.findByText("Couldn't load Global skills.", {}, { timeout: 8000 });
  await pause(1000);
  expect(screen.queryByTestId('skills-empty-state')).not.toBeNull();
  const removals = countRemovals('[role="alert"], [data-testid="skills-empty-state"]');
  await saveThreePages(brain);
  expect(removals()).toBe(0);
}, 20_000);
