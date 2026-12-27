import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const indexTsPath = resolve(fileURLToPath(new URL('../../src/main/index.ts', import.meta.url)));
const src = readFileSync(indexTsPath, 'utf-8');

const FIX = (what: string): string =>
  `\n[install-in-flight] ${what}\n\n` +
  `Crash detection asks whether an update install was in flight during the span the previous\n` +
  `session died in. The boot closure in index.ts is the only place that span reaches the updater,\n` +
  `and it must forward the span it was handed. Reading this boot's clock instead type-checks and\n` +
  `narrows the span, which fabricates crash prompts the app never owed.\n`;

describe('install-in-flight death-span wiring (bypass-pin)', () => {
  test('index.ts forwards the span it was handed to the updater', () => {
    const wiring =
      /installInFlight:\s*\(\s*(\w+)\s*\)\s*=>\s*installWasInFlightDuring\(\s*loadAppState\(\)\s*,\s*\1\s*,?\s*\)/g;
    expect(
      (src.match(wiring) ?? []).length,
      FIX('index.ts no longer forwards the death span straight through to the updater.'),
    ).toBe(1);
  });

  test('crash detection runs before the updater reconciles the attempt', () => {
    const detectionAt = src.indexOf('crashDetection.detectBootCrash()');
    const updaterBootAt = src.indexOf('autoUpdaterHandle = await bootAutoUpdater(');
    expect(detectionAt).toBeGreaterThan(-1);
    expect(updaterBootAt).toBeGreaterThan(detectionAt);
  });
});
