import type { HandoffOutcome, InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { applyFailure } from '@/lib/agent-connections';
import type { Brain } from '@/lib/brain-paths';
import { toast } from '@/lib/toast';
import { saveStickyAgent } from '@/lib/unified-agent-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const { dispatchHandoff } = vi.hoisted(() => ({
  dispatchHandoff: vi.fn<() => Promise<HandoffOutcome>>(),
}));
vi.mock('@/lib/handoff/dispatch', () => ({ dispatchHandoff }));
vi.mock('@/lib/handoff/telemetry', () => ({ recordHandoff: async () => undefined }));

const installed: Record<string, InstallState> = { cursor: { installed: true } };
vi.mock('@/components/handoff/useInstalledAgents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>()),
  useInstalledAgents: () => ({ states: installed, refresh: () => Promise.resolve() }),
}));

const project: Brain = { contentDir: '/tmp/project', pathSeparator: '/' };
vi.mock('@/lib/use-brain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-brain')>()),
  useBrain: () => project,
}));

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { ExternalHandoffGateProvider } = await import('@/components/handoff/ExternalHandoffGate');

afterEach(() => {
  toast.clearAll();
  cleanup();
  localStorage.clear();
});

test('Try again in the message about an app that did not open clears the prompt once the app opens', async () => {
  saveStickyAgent('cursor');
  dispatchHandoff
    .mockResolvedValueOnce({ ok: false, reason: 'dispatch-error' })
    .mockResolvedValueOnce({ ok: true });
  renderWithI18n(
    <ExternalHandoffGateProvider applyConnections={async () => applyFailure('offline')}>
      <CreatePromptComposer scenario="existing-repo" />
      <BaseToaster />
    </ExternalHandoffGateProvider>,
  );
  const box = page.getByRole('textbox', { name: 'Ask an agent' });
  await userEvent.click(box);
  await userEvent.keyboard('Draft the launch post');
  await userEvent.click(screen.getByTestId('create-with-agent'));
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect.element(retry).toBeVisible();
  await expect.element(box).toHaveTextContent('Draft the launch post');

  await userEvent.click(retry);

  await waitFor(() => expect(dispatchHandoff).toHaveBeenCalledTimes(2));
  await expect.element(page.getByText('Opened in Cursor.')).toBeVisible();
  await expect.poll(() => box.element().textContent?.trim()).toBe('');
});
