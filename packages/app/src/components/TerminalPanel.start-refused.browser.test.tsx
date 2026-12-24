import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkDesktopBridge, OkPtyCreateResult } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockWebglAddon {
  dispose() {}
}

vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actualWebgl = await importOriginal<object>();
  return { ...actualWebgl, WebglAddon: MockWebglAddon };
});

const { TerminalPanel } = await import('./TerminalPanel');

afterEach(() => {
  cleanup();
});

function bridgeAnswering(...answers: OkPtyCreateResult[]) {
  const creates: { launchCli?: string }[] = [];
  const terminal = {
    create: async (request: { launchCli?: string }) => {
      creates.push(request);
      return answers[Math.min(creates.length, answers.length) - 1];
    },
    input: () => {},
    resize: () => {},
    kill: async () => {},
    drain: () => {},
    adopt: async () => ({ ok: true as const, replay: '' }),
    start: async () => ({ ok: true as const, replay: '' }),
    onData: () => () => {},
    onExit: () => () => {},
    onNotice: () => () => {},
    claudePreflight: async () => ({ claude: 'present' as const }),
    cliPreflight: async () => ({ onPath: 'present' as const }),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: async () => {} },
      config: { e2eSmoke: false },
      platform: 'linux',
      getPathForFile: (file: File) => `/home/me/${file.name}`,
    } as unknown as OkDesktopBridge,
    creates,
  };
}

test("an agent CLI whose folder couldn't be prepared says the terminal couldn't start, and Try again launches it again", async () => {
  const { bridge, creates } = bridgeAnswering(
    { ok: false, reason: 'agent-folder-unavailable' },
    { ok: true, ptyId: 'pty-1', folder: null },
  );
  renderWithI18n(
    <TerminalPanel bridge={bridge} launch={{ prompt: null, cli: 'claude', nonce: 1 }} />,
  );

  const alert = within(await screen.findByRole('alert'));
  expect(alert.getByText("The terminal couldn't start.")).toBeVisible();
  expect(alert.getByText("The folder this agent works in couldn't be prepared.")).toBeVisible();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

  await waitFor(() =>
    expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
  );
  expect(creates.map((request) => request.launchCli)).toEqual(['claude', 'claude']);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('Try again is in view when it takes the keyboard in a dock too short for the whole message', async () => {
  const { bridge } = bridgeAnswering({ ok: false, reason: 'agent-folder-unavailable' });
  renderWithI18n(
    <div style={{ height: 68 }}>
      <TerminalPanel bridge={bridge} launch={{ prompt: null, cli: 'claude', nonce: 1 }} />
    </div>,
  );

  const tryAgain = page.getByRole('button', { name: 'Try again' });
  await expect.element(tryAgain).toHaveFocus();
  await expect.element(tryAgain).toBeInViewport({ ratio: 1 });
});

test('a terminal refused for want of a brain folder still says so', async () => {
  const { bridge } = bridgeAnswering({ ok: false, reason: 'no-project' });
  renderWithI18n(<TerminalPanel bridge={bridge} />);

  const alert = within(await screen.findByRole('alert'));
  expect(
    alert.getByText("There's no brain folder for this window, so a terminal can't start here."),
  ).toBeVisible();
});
