import { AGENT_REGISTRY, EDITOR_LABELS, guidanceId } from '@inkeep/openknowledge-core';
import type { Messages } from '@lingui/core';
import { describe, expect, test, vi } from 'vitest';
import { guidanceText, troubleshootingText } from '@/lib/agent-guidance-copy';
import { i18n } from '@/lib/i18n';
import plCatalog from '@/locales/pl/messages.json';

const registryRefs = Object.values(AGENT_REGISTRY).flatMap((agent) =>
  agent.satisfiers.flatMap((satisfier) =>
    [satisfier.guidance, satisfier.followup, ...satisfier.troubleshooting].filter(
      (ref) => ref !== undefined,
    ),
  ),
);

describe('guidance and troubleshooting copy', () => {
  test('every guidance and troubleshooting ref the registry declares resolves to copy naming its agent', () => {
    const declared = registryRefs.filter((ref) => !ref.id.startsWith('followup.'));
    expect(declared.length).toBeGreaterThan(0);
    for (const ref of declared) {
      const text = ref.id.startsWith('guidance.') ? guidanceText(ref) : troubleshootingText(ref);
      expect(text, ref.id).not.toBeNull();
      const agent = String(ref.params?.agent);
      expect(text, ref.id).toContain(EDITOR_LABELS[agent as keyof typeof EDITOR_LABELS] ?? agent);
    }
  });

  test("Codex's desktop note speaks only while the desktop app ignores the project config", () => {
    const base = { id: guidanceId('troubleshooting.codex.desktop-project-config') };
    expect(
      troubleshootingText({ ...base, params: { agent: 'codex', honoredByDesktop: false } }),
    ).toBe('The Codex desktop app ignores this project config; only the Codex CLI reads it.');
    expect(
      troubleshootingText({ ...base, params: { agent: 'codex', honoredByDesktop: true } }),
    ).toBeNull();
  });

  test.each([
    {
      server: 'team-knowledge',
      channel: 'openknowledge-beta',
      named: 'team-knowledge',
    },
    { server: null, channel: 'openknowledge-beta', named: 'openknowledge-beta' },
    { server: null, channel: undefined, named: 'openknowledge' },
  ])(
    "Cursor's note names $named, from its reference, else the desktop channel, else Stable",
    ({ server, channel, named }) => {
      vi.stubGlobal('window', { okDesktop: channel && { mcpServerName: channel } });
      try {
        const text = troubleshootingText({
          id: guidanceId('troubleshooting.cursor.project-entry-not-loaded'),
          params: server === null ? { agent: 'cursor' } : { agent: 'cursor', server },
        });
        expect(text).toContain(`pick ${named} and`);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  test('Polish guidance retains the editor and configured server names', () => {
    const previousLocale = i18n.locale;
    i18n.load('pl', plCatalog.messages as unknown as Messages);
    i18n.activate('pl');
    vi.stubGlobal('window', { okDesktop: { mcpServerName: 'openknowledge-beta' } });
    try {
      const troubleshooting = troubleshootingText({
        id: guidanceId('troubleshooting.cursor.project-entry-not-loaded'),
        params: { agent: 'cursor', server: 'team-knowledge' },
      });
      const betaTroubleshooting = troubleshootingText({
        id: guidanceId('troubleshooting.cursor.project-entry-not-loaded'),
        params: { agent: 'cursor' },
      });
      const guidance = guidanceText({
        id: guidanceId('guidance.mcp.managed-file'),
        params: { agent: 'pi' },
      });
      expect(troubleshooting).toContain('team-knowledge');
      expect(betaTroubleshooting).toContain('openknowledge-beta');
      expect(guidance).toContain('Pi');
    } finally {
      vi.unstubAllGlobals();
      i18n.activate(previousLocale);
    }
  });

  test('a ref without an agent or with an unknown id renders nothing', () => {
    expect(guidanceText(undefined)).toBeNull();
    expect(guidanceText({ id: guidanceId('guidance.mcp.user-config') })).toBeNull();
    expect(
      troubleshootingText({
        id: guidanceId('troubleshooting.unwritten'),
        params: { agent: 'claude' },
      }),
    ).toBeNull();
  });
});
