import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { EditorServerCapabilitiesRegistry } from './server-capabilities-registry.ts';

const WIN_A = 1;
const WIN_B = 2;

const WITHOUT_DUPLICATE = {
  fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: false, assetDuplicate: false },
};

describe('EditorServerCapabilitiesRegistry', () => {
  test('a window that never pushed reads every file operation as offered', () => {
    const registry = new EditorServerCapabilitiesRegistry();
    registry.update(WIN_A, WITHOUT_DUPLICATE);

    expect(registry.current(WIN_B)).toEqual({
      fileOps: ALL_FILE_OPS_CAPABILITIES,
    });
  });

  test('each window keeps the capabilities its own server reported', () => {
    const registry = new EditorServerCapabilitiesRegistry();
    registry.update(WIN_A, WITHOUT_DUPLICATE);
    registry.update(WIN_B, { fileOps: ALL_FILE_OPS_CAPABILITIES });

    expect(registry.current(WIN_A)).toEqual(WITHOUT_DUPLICATE);
    expect(registry.current(WIN_B).fileOps.assetDuplicate).toBe(true);
  });

  test('a closed window stops lending its capabilities to an unfocused menu', () => {
    const registry = new EditorServerCapabilitiesRegistry();
    registry.update(WIN_A, WITHOUT_DUPLICATE);
    expect(registry.current(null)).toEqual(WITHOUT_DUPLICATE);

    registry.delete(WIN_A);

    expect(registry.current(null).fileOps).toEqual(ALL_FILE_OPS_CAPABILITIES);
  });
});
