import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { switchBrainScope } from './brain-scope';
import {
  __resetBrainRuntimeForTests,
  hasBrainRuntime,
  isRuntimeProfileResolved,
  seededRuntimeProfile,
  setBrainRuntime,
  subscribeRuntimeProfile,
} from './runtime-profile';

function shellPage(content: string): Parameters<typeof seededRuntimeProfile>[0] {
  return {
    document: {
      querySelector: (selector: string) =>
        selector === `meta[name="${LAUNCHER_SHELL_META_NAME}"]`
          ? { getAttribute: () => content }
          : null,
    } as unknown as Document,
  };
}

test.each([true, false])(
  'the profile is resolved once a server answers with a brain runtime of %s',
  (brainRuntime) => {
    onTestFinished(__resetBrainRuntimeForTests);
    expect(isRuntimeProfileResolved()).toBe(false);
    setBrainRuntime(brainRuntime);
    expect(hasBrainRuntime()).toBe(brainRuntime);
    expect(isRuntimeProfileResolved()).toBe(true);
  },
);

function showLocalBrain(): void {
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4310',
    name: 'notes',
    folder: '/Users/me/notes',
  });
}

describe('seededRuntimeProfile', () => {
  test('a browser host is unresolved until the server answers', () => {
    expect(seededRuntimeProfile(undefined)).toEqual({ brainRuntime: false, resolved: false });
    expect(seededRuntimeProfile({})).toEqual({ brainRuntime: false, resolved: false });
    expect(seededRuntimeProfile(shellPage(LAUNCHER_SHELL_META_CONTENT))).toEqual({
      brainRuntime: false,
      resolved: false,
    });
  });

  test('a Cloud web shell page has a brain runtime from the first render', () => {
    expect(seededRuntimeProfile(shellPage(CLOUD_WEB_SHELL_META_CONTENT))).toEqual({
      brainRuntime: true,
      resolved: true,
    });
  });

  test('a desktop window is resolved from the first render and has no brain runtime of its own', () => {
    expect(seededRuntimeProfile({ okDesktop: { windowKind: 'main' } })).toEqual({
      brainRuntime: false,
      resolved: true,
    });
  });
});

describe('the brain runtime of a shown brain', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
    Reflect.deleteProperty(globalThis, 'window');
  });

  test('is on in a desktop window exactly while it shows one, and readers hear each change', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { okDesktop: { windowKind: 'main' } },
    });
    const heard = vi.fn();
    const stop = subscribeRuntimeProfile(heard);

    expect(hasBrainRuntime()).toBe(false);
    showLocalBrain();
    expect(hasBrainRuntime()).toBe(true);
    switchBrainScope({ brainPath: null });
    expect(hasBrainRuntime()).toBe(false);
    stop();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  test('a browser tab takes no runtime from the shown brain, and its readers hear nothing', () => {
    const heard = vi.fn();
    const stop = subscribeRuntimeProfile(heard);
    showLocalBrain();
    expect(hasBrainRuntime()).toBe(false);
    switchBrainScope({ brainPath: null });
    stop();
    expect(heard).not.toHaveBeenCalled();
  });
});
