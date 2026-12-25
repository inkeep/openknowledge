import { afterEach, expect, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import {
  clientOutdatedGuidance,
  unknownGeneralAccessGuidance,
  unknownSharingGuidance,
  unknownTeamGeneralAccessGuidance,
  unknownWorkspaceGuidance,
  unreadableAnswerGuidance,
} from './public-api-guidance';

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each([
  ['a browser tab', undefined, 'Reload the page'],
  ['the desktop app', {}, 'Update'],
  [
    'a desktop app its owner builds',
    { config: { updateEligibility: 'self-managed' } },
    'Rebuild from newer source and reopen the app',
  ],
])(
  'in %s, everything this version is too old for says how to update there',
  (_host, okDesktop, step) => {
    vi.stubGlobal('window', { okDesktop });
    const guidance = {
      refusedAsOutdated: clientOutdatedGuidance(),
      unreadableAnswer: unreadableAnswerGuidance(),
      workspace: i18n._(unknownWorkspaceGuidance()),
      sharing: i18n._(unknownSharingGuidance()),
      generalAccess: i18n._(unknownGeneralAccessGuidance()),
      teamAccess: i18n._(unknownTeamGeneralAccessGuidance()),
    };
    for (const [about, text] of Object.entries(guidance)) expect(text, about).toContain(step);
  },
);
