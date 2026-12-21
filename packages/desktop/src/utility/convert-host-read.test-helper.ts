import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import * as daemon from '@inkeep/openknowledge-daemon';
import * as local from '@inkeep/openknowledge-local-brain';
import * as named from '@inkeep/openknowledge-node-sqlite-host/cloud-conversion';
import * as receipt from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import * as records from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import * as binding from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { z } from 'zod';
import { handleConvertHostRequest } from './convert-host.ts';

assert(parentPort, 'Moved folder read requires a worker thread');
const { stateRoot, request, brokenBindingRoot, nativeBindingRoot } = z
  .object({
    stateRoot: z.string(),
    brokenBindingRoot: z.string(),
    nativeBindingRoot: z.string(),
    request: z.object({
      kind: z.literal('read-conversion'),
      project: z.object({
        kind: z.literal('folder'),
        projectDir: z.string(),
        contentDir: z.string(),
        name: z.string(),
      }),
    }),
  })
  .parse(workerData);
const context = {
  modules: { local, named, daemon, receipt, records, binding },
  stateRoot,
  nativeBindingRoot,
};
await assert.rejects(
  handleConvertHostRequest({ ...context, nativeBindingRoot: brokenBindingRoot }, request),
  local.UnreadableCloudMoveError,
);
parentPort.postMessage(await handleConvertHostRequest(context, request));
