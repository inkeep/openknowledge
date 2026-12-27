import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { resolveDetachedNodeExecutable } from '../resolve-detached-spawn-args.ts';
import { probeSlidevReady, realSpawnSlidev } from '../slidev-server.ts';
import { LocalSlidevStartError, type LocalSlidevStarter, startLocalSlidev } from './local-deck.ts';
import type { SlidevToolchainResolver } from './slidev-toolchain.ts';

export function createLocalSlidevStarter(options: {
  toolchain: SlidevToolchainResolver;
  isPackaged: boolean;
  nodeExecutable: string;
  platform?: NodeJS.Platform;
}): LocalSlidevStarter {
  return async (docPath, brainRoot, compilerToken, previewPreset) => {
    const location = await options.toolchain.resolve();
    if (!location) throw new SlidePreviewError({ code: 'toolchain' }, false);
    try {
      return await startLocalSlidev({
        spawnSlidev: () =>
          realSpawnSlidev({
            projectRoot: brainRoot,
            docPath,
            nodeExecutable: resolveDetachedNodeExecutable(
              options.platform ?? process.platform,
              options.isPackaged,
              options.nodeExecutable,
            ),
            runnerScript: location.runnerScript,
            payloadRoot: location.payloadRoot,
            compilerToken,
            previewPreset,
          }),
        probeReady: (port) => probeSlidevReady(port, compilerToken),
        now: Date.now,
        delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
    } catch (error) {
      if (error instanceof LocalSlidevStartError && error.reason === 'exited-early')
        options.toolchain.suspect(location);
      throw error;
    }
  };
}
