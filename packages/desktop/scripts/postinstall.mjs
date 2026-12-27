#!/usr/bin/env node
import {
  ensureNodePtySpawnHelperExecutableInNodeModulesSafe,
  shouldEnsureNodePtySpawnHelper,
} from './ensure-node-pty-exec.mjs';

if (shouldEnsureNodePtySpawnHelper()) {
  const spawnHelper = ensureNodePtySpawnHelperExecutableInNodeModulesSafe();
  if (spawnHelper.ok) {
    console.log(
      `[desktop postinstall] node-pty spawn-helper marked executable (${spawnHelper.chmodded.length} file(s))`,
    );
  } else {
    console.warn(
      `[desktop postinstall] could not make node-pty spawn-helper executable: ${spawnHelper.error.message}`,
    );
  }
}
