import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { BrainScopeBoundary } from '@/cloud-web/BrainScopeBoundary';
import { getBrainScope, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { TerminalHostLeavingContext } from '@/lib/terminal-host-leaving';
import { TerminalPanel } from './TerminalPanel';
import { openTerminal, terminalHost } from './terminal-panel.test-helper';

const SHELL = 'live-terminal-1';
const BRAIN_A = '/brains/a';
const BRAIN_B = '/brains/b';

function inBrain(brainPath: string, children: ReactNode) {
  return (
    <BrainScopeBoundary brainPath={brainPath} fallback={null}>
      {children}
    </BrainScopeBoundary>
  );
}

function openInEditor() {
  const leaving = { current: false };
  const terminal = openTerminal({
    wrap: (panel) =>
      inBrain(
        BRAIN_A,
        <TerminalHostLeavingContext value={leaving}>{panel}</TerminalHostLeavingContext>,
      ),
  });
  return {
    ...terminal,
    leave() {
      leaving.current = true;
      terminal.replace(inBrain(BRAIN_A, null));
    },
    returnToEditor() {
      terminal.replace(
        inBrain(BRAIN_A, <TerminalPanel bridge={terminal.bridge} adoptPtyId={SHELL} />),
      );
    },
  };
}

function acknowledged(terminal: ReturnType<typeof openTerminal>) {
  return terminal.requests.drain.reduce((sum, [, bytes]) => sum + bytes, 0);
}

beforeEach(() => {
  initializeBrainScope({ brainPath: BRAIN_A });
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

test('a docked shell keeps running when the window moves to another brain, and ends when its tab closes', async () => {
  const terminal = openTerminal({ wrap: (panel) => inBrain(BRAIN_A, panel) });
  await terminal.running();
  terminal.replace(inBrain(BRAIN_B, <TerminalPanel bridge={terminal.bridge} />));
  await expect.poll(() => getBrainScope().brainPath).toBe(BRAIN_B);
  await expect.poll(() => terminal.requests.start).toEqual([SHELL, 'live-terminal-2']);
  await terminal.running();
  expect(terminal.requests.kill).toEqual([]);

  terminal.replace(inBrain(BRAIN_B, null));
  await expect.poll(() => terminal.requests.kill).toEqual(['live-terminal-2']);
});

test('a shell still being created when the window moves to another brain is ended once created', async () => {
  const host = terminalHost();
  const created = Promise.withResolvers<void>();
  const create = host.terminal.create;
  host.terminal.create = async (request) => {
    const answer = await create(request);
    if (host.requests.create.length === 1) await created.promise;
    return answer;
  };
  const terminal = openTerminal({ host, wrap: (panel) => inBrain(BRAIN_A, panel) });
  await expect.poll(() => host.requests.create).toHaveLength(1);

  terminal.replace(inBrain(BRAIN_B, null));
  await expect.poll(() => getBrainScope().brainPath).toBe(BRAIN_B);
  created.resolve();

  await expect.poll(() => host.requests.kill).toEqual([SHELL]);
  expect(host.requests.start).toEqual([]);
});

test('a shell left on an unknown address stops acknowledging output on a brain switch and resumes once on return', async () => {
  const terminal = openInEditor();
  await terminal.running();
  terminal.leave();
  const whileAway = 'make: building target 3 of 9\r\n';
  terminal.print(SHELL, whileAway);
  expect(terminal.requests.drain).toEqual([[SHELL, whileAway.length]]);

  terminal.replace(inBrain(BRAIN_B, null));
  await expect.poll(() => getBrainScope().brainPath).toBe(BRAIN_B);
  terminal.print(SHELL, 'make: building target 5 of 9\r\n');
  expect(terminal.requests.drain).toHaveLength(1);

  terminal.returnToEditor();
  await expect.poll(() => terminal.requests.adopt).toEqual([SHELL]);
  await terminal.running();
  const chunk = 'make: building target 7 of 9\r\n';
  terminal.print(SHELL, chunk);
  await expect.poll(terminal.shown).toContain('make: building target 7 of 9');
  await expect
    .poll(() => terminal.requests.drain)
    .toEqual([
      [SHELL, whileAway.length],
      [SHELL, chunk.length],
    ]);
  expect(terminal.requests.kill).toEqual([]);
});

test('leaving the editor acknowledges pending output once and restores it on return', async () => {
  const terminal = openInEditor();
  await terminal.running();
  const inFlight = ['npm install\r\n', 'added 312 packages in 4s\r\n'];
  for (const chunk of inFlight) terminal.print(SHELL, chunk);
  expect(terminal.requests.drain).toEqual([]);

  terminal.leave();
  expect(acknowledged(terminal)).toBe(inFlight.join('').length);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(acknowledged(terminal)).toBe(inFlight.join('').length);
  expect(terminal.requests.kill).toEqual([]);

  terminal.returnToEditor();
  await terminal.running();
  expect(terminal.requests.create).toHaveLength(1);
  await expect.poll(terminal.shown).toContain('added 312 packages in 4s');
  expect(terminal.box.querySelectorAll('.xterm')).toHaveLength(1);
});
