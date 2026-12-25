import {
  agentCliCommandPathId,
  buildConnectionsView,
  CENTRAL_SKILL_STORE_PATH_ID,
  editorPathId,
} from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { connectionPathDisplay } from './agent-connection-paths.ts';

describe('connectionPathDisplay', () => {
  test.each([
    [editorPathId('editor-project-config', 'codex'), '.codex/config.toml'],
    [editorPathId('editor-project-skill-root', 'codex'), '.agents/skills/openknowledge/'],
    [editorPathId('editor-user-skill-root', 'codex'), '~/.agents/skills/openknowledge/'],
    [CENTRAL_SKILL_STORE_PATH_ID, '~/.agents/skills/openknowledge/'],
    [editorPathId('editor-user-config', 'codex'), null],
    [agentCliCommandPathId('codex'), null],
    ['not-a-path-id', null],
    [undefined, null],
  ])('%s is shown as %s', (pathId, shown) => {
    expect(connectionPathDisplay(pathId)).toBe(shown);
  });

  test('a shared file is named by its owner, not by the agent reading it', () => {
    const row = buildConnectionsView({ agentIds: ['copilot'] }).rows[0];
    const cell = row?.scopes
      .flatMap((group) => group.cells)
      .find((candidate) => candidate.satisfierId === 'copilot/mcp/project/config-entry');
    expect(cell).toBeDefined();
    expect(connectionPathDisplay(cell?.pathId)).toBe('.mcp.json');
  });

  describe('the Pi brain bridge file', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    test.each([
      ['openknowledge', '.pi/extensions/openknowledge.ts'],
      ['openknowledge-beta', '.pi/extensions/openknowledge-beta.ts'],
      ['openknowledge-cloud', '.pi/extensions/openknowledge-cloud.ts'],
    ])('is the running app’s own extension when its command is %s', (cliCommandName, path) => {
      vi.stubGlobal('window', { okDesktop: { cliCommandName } });
      expect(connectionPathDisplay(editorPathId('editor-project-config', 'pi'))).toBe(path);
    });

    test('is the Stable extension without a desktop bridge', () => {
      expect(connectionPathDisplay(editorPathId('editor-project-config', 'pi'))).toBe(
        '.pi/extensions/openknowledge.ts',
      );
    });
  });
});
