import { hostname } from 'node:os';
import {
  assessProcessIdentity,
  readMachineId,
  readSystemProcessStart,
  verdictHoldsLock,
} from '@inkeep/openknowledge-core/background-host/relay-client';

type Assessment = Parameters<typeof assessProcessIdentity>;

export function lightLockCheck(home: string) {
  const machineId = readMachineId(home);
  return {
    assess: (holder: Assessment[0], check: Assessment[1] = {}) =>
      assessProcessIdentity(
        holder,
        { ...check, readProcessStart: readSystemProcessStart },
        (lock) =>
          typeof lock.machineId === 'string' && machineId
            ? lock.machineId === machineId
            : lock.hostname === hostname(),
      ),
    holds: verdictHoldsLock,
  };
}
