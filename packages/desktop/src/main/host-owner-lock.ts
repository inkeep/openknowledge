import { createRequire } from 'node:module';
import {
  type FileLockConstructor,
  ownerLockClaimer,
} from '@inkeep/openknowledge-server/retired-home-move';

const NATIVE_CONFIG_PACKAGE = '@inkeep/openknowledge-native-config';

function loadFileLock(): FileLockConstructor | null {
  try {
    return (
      createRequire(import.meta.url)(
        NATIVE_CONFIG_PACKAGE,
      ) as typeof import('@inkeep/openknowledge-native-config')
    ).FileLock;
  } catch {
    return null;
  }
}

export function hostOwnerLockClaimer(): ReturnType<typeof ownerLockClaimer> {
  return ownerLockClaimer(loadFileLock());
}
