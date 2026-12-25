import { type MessageDescriptor, type Messages, setupI18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { describe, expect, test } from 'vitest';
import catalog from '../locales/fr/messages.json';

const french = setupI18n({
  locale: 'fr',
  messages: { fr: catalog.messages as unknown as Messages },
});
const previewTabs = "Onglets d'aperçu";

function formatConfirmation({ id, values }: MessageDescriptor): string {
  return french._(id, values);
}

describe('French settings confirmations', () => {
  test('uses correct agreement when setting a value', () => {
    const confirmation = formatConfirmation(
      msg`${{ label: 'Liens internes cassés' }} set to ${{ choice: 'Ne pas afficher' }}`,
    );

    expect(confirmation).toBe('Liens internes cassés : Ne pas afficher');
  });

  test('uses correct agreement when enabling preview tabs', () => {
    const confirmation = formatConfirmation(msg`${{ label: previewTabs }} turned on`);

    expect(confirmation).toBe("Option activée : Onglets d'aperçu");
  });

  test('uses correct agreement when disabling preview tabs', () => {
    const confirmation = formatConfirmation(msg`${{ label: previewTabs }} turned off`);

    expect(confirmation).toBe("Option désactivée : Onglets d'aperçu");
  });

  test('uses correct agreement when resetting preview tabs', () => {
    const confirmation = formatConfirmation(msg`${{ setting: previewTabs }} saved`);

    expect(confirmation).toBe("Paramètre enregistré : Onglets d'aperçu");
  });
});
