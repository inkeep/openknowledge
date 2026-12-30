import { onTestFinished } from 'vitest';
import { cdp } from 'vitest/browser';

export async function emulateComputerLocale(locale: string): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setLocaleOverride', {});
  });
  await cdp().send('Emulation.setLocaleOverride', { locale });
}
