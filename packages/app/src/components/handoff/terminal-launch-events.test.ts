import type { TerminalCli } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  requestTerminalCommandLaunch,
  requestTerminalLaunch,
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchRequest,
} from './terminal-launch-events';

describe('terminal-launch-events', () => {
  test('delivers the composed prompt + chosen CLI from request to subscriber', () => {
    const target = new EventTarget();
    const received: Array<{ prompt: string; cli: TerminalCli }> = [];
    const unsub = subscribeToTerminalLaunchRequests((request) => {
      if (request.kind === 'cli') received.push({ prompt: request.prompt, cli: request.cli });
    }, target);

    requestTerminalLaunch(
      "Let's work on `foo.md` using OpenKnowledge.",
      'codex',
      undefined,
      target,
    );
    expect(received).toEqual([
      { prompt: "Let's work on `foo.md` using OpenKnowledge.", cli: 'codex' },
    ]);

    unsub();
    requestTerminalLaunch('after unsubscribe', 'cursor', undefined, target);
    expect(received).toHaveLength(1);
  });

  test.each([
    { options: undefined, expected: false, label: 'defaults to running the prompt' },
    { options: { stage: true }, expected: true, label: 'stage:true defers to the input' },
  ])('$label', ({ options, expected }) => {
    const target = new EventTarget();
    const received: boolean[] = [];
    const unsub = subscribeToTerminalLaunchRequests((request) => {
      if (request.kind === 'cli') received.push(request.stage);
    }, target);

    requestTerminalLaunch('some text', 'claude', options, target);
    expect(received).toEqual([expected]);
    unsub();
  });

  test('a box whose prompt no terminal takes is told so, and one that is taken hears its first answer only', () => {
    const target = new EventTarget();
    const answers: boolean[] = [];
    const send = () =>
      requestTerminalLaunch('hi', 'claude', { onSettled: (sent) => answers.push(sent) }, target);
    send();
    expect(answers).toEqual([false]);

    const taken: TerminalLaunchRequest[] = [];
    subscribeToTerminalLaunchRequests((request) => {
      taken.push(request);
    }, target);
    send();
    expect(answers).toEqual([false]);
    const [request] = taken;
    if (request?.kind !== 'cli') throw new Error('the terminal was asked for no CLI');
    request.receipt?.settle(true);
    request.receipt?.settle(false);
    expect(answers).toEqual([false, true]);
  });

  test('a CLI launch names the chat that opened it for sign-in', () => {
    const target = new EventTarget();
    const received: TerminalLaunchRequest[] = [];
    subscribeToTerminalLaunchRequests((request) => received.push(request), target);
    requestTerminalLaunch('', 'claude', { signInThreadId: 't1' }, target);
    expect(received).toEqual([
      { kind: 'cli', prompt: '', cli: 'claude', stage: false, signInThreadId: 't1' },
    ]);
  });

  test('a command launch carries the command, its label and the signing-in chat', () => {
    const target = new EventTarget();
    const received: TerminalLaunchRequest[] = [];
    subscribeToTerminalLaunchRequests((request) => received.push(request), target);
    requestTerminalCommandLaunch(
      {
        label: 'Log in with Auggie',
        command: { executable: 'auggie', args: ['--acp', 'login'], env: {}, pathPrepend: [] },
        signInThreadId: 't1',
      },
      target,
    );
    expect(received).toEqual([
      {
        kind: 'command',
        label: 'Log in with Auggie',
        command: { executable: 'auggie', args: ['--acp', 'login'], env: {}, pathPrepend: [] },
        signInThreadId: 't1',
      },
    ]);
  });
});
