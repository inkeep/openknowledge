import { Activity, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { BrainScopeBoundary } from '@/cloud-web/BrainScopeBoundary';
import { getBrainScope, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { EditorHiddenContext } from '@/lib/editor-hidden';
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

function openBesideSettings() {
  const editorHidden = { current: false };
  const inEditor = (panel: ReactNode) => (
    <EditorHiddenContext value={editorHidden}>
      <Activity mode={editorHidden.current ? 'hidden' : 'visible'}>{panel}</Activity>
    </EditorHiddenContext>
  );
  const terminal = openTerminal({ wrap: (panel) => inBrain(BRAIN_A, inEditor(panel)) });
  const show = (hidden: boolean, panel: ReactNode) => {
    editorHidden.current = hidden;
    terminal.replace(inBrain(BRAIN_A, inEditor(panel)));
  };
  return { ...terminal, show };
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

test('a shell left behind Brain settings when the window moves to another brain has each later chunk of its output acknowledged once after the window comes back', async () => {
  const terminal = openBesideSettings();
  await terminal.running();
  terminal.show(true, <TerminalPanel bridge={terminal.bridge} />);
  const behindSettings = 'make: building target 3 of 9\r\n';
  terminal.print(SHELL, behindSettings);
  expect(terminal.requests.drain).toEqual([[SHELL, behindSettings.length]]);

  terminal.replace(inBrain(BRAIN_B, null));
  await expect.poll(() => getBrainScope().brainPath).toBe(BRAIN_B);
  terminal.print(SHELL, 'make: building target 5 of 9\r\n');
  expect(terminal.requests.drain).toHaveLength(1);

  terminal.show(false, <TerminalPanel bridge={terminal.bridge} adoptPtyId={SHELL} />);
  await expect.poll(() => terminal.requests.adopt).toEqual([SHELL]);
  await terminal.running();
  const chunk = 'make: building target 7 of 9\r\n';
  terminal.print(SHELL, chunk);
  await expect.poll(terminal.shown).toContain('make: building target 7 of 9');
  await expect
    .poll(() => terminal.requests.drain)
    .toEqual([
      [SHELL, behindSettings.length],
      [SHELL, chunk.length],
    ]);
  expect(terminal.requests.kill).toEqual([]);
});

test('output a shell had not finished drawing when it was left behind Brain settings is acknowledged once', async () => {
  const terminal = openBesideSettings();
  await terminal.running();
  const inFlight = ['npm install\r\n', 'added 312 packages in 4s\r\n'];
  for (const chunk of inFlight) terminal.print(SHELL, chunk);
  expect(terminal.requests.drain).toEqual([]);

  terminal.show(true, <TerminalPanel bridge={terminal.bridge} />);
  expect(acknowledged(terminal)).toBe(inFlight.join('').length);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(acknowledged(terminal)).toBe(inFlight.join('').length);
  expect(terminal.requests.kill).toEqual([]);

  terminal.show(false, <TerminalPanel bridge={terminal.bridge} />);
  await terminal.running();
  expect(terminal.requests.create).toHaveLength(1);
  await expect.poll(terminal.shown).toContain('added 312 packages in 4s');
  expect(terminal.box.querySelectorAll('.xterm')).toHaveLength(1);
});
