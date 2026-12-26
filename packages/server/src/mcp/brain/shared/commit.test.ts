import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import type { AgentSessionIdentity } from '../../../agent-sessions.ts';
import { memoryStore } from '../../../bash/crdt-fs.test-helper.ts';
import { testExecDeps } from '../exec-tool.test-helper.ts';
import { runCallerCommand } from './commit.ts';

describe('runCallerCommand', () => {
  const caller = () => ({ session: 'session', actor: 'agent' });

  test('reads the expected head instead of an outdated mirror', async () => {
    const name = storedDocumentPath('notes/a.md');
    const store = memoryStore({ [name]: 'one\n' });
    store.editAfterMirror(name, (text) => text.insert(text.length, 'two\n'));
    const version = { epoch: 'e1', seq: 2 };
    const result = await runCallerCommand({ exec: testExecDeps(store), caller }, undefined, {
      command: 'cat notes/a.md',
      expectedHeads: [{ name, version }],
    });

    expect(result).toMatchObject({
      kind: 'ran',
      run: { exitCode: 0, stdout: 'one\ntwo\n', reads: [{ documentPath: name, version }] },
    });
  });

  test('passes the connected writer identity to the edited page', async () => {
    const writers = new Map<string, AgentSessionIdentity | undefined>();
    const exec = testExecDeps();
    const result = await runCallerCommand(
      {
        exec: {
          ...exec,
          commit: {
            ...exec.commit,
            shellSessions: {
              bindStagedWriter: (path, _epoch, _agent, identity) => {
                writers.set(path, identity);
                return undefined;
              },
              markUncapturedWrite: () => {},
              reserveStagedPublications: async () => () => {},
            },
          },
        },
        caller: () => ({ session: 'mcp-editor', connectionId: 'mcp-editor', actor: 'agent-mcp' }),
        clientName: () => 'codex-mcp-client',
      },
      undefined,
      { command: 'echo added >> notes.md' },
    );

    expect(result).toMatchObject({ kind: 'ran', run: { exitCode: 0 } });
    expect(writers.get('notes.md')).toMatchObject({
      displayName: 'Codex',
      clientName: 'codex-mcp-client',
    });
  });

  test('refuses a command that writes too many files', async () => {
    const result = await runCallerCommand({ exec: testExecDeps(), caller }, undefined, {
      command: 'for i in $(seq 1 101); do echo x > "p$i.md"; done',
    });

    expect(result).toMatchObject({ kind: 'refused', run: { refusal: { code: 'too-many-files' } } });
  });
});
