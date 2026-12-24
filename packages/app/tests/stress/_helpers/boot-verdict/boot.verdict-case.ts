import { expect } from '@playwright/test';
import { bootedTest, bootFailureTest, setupRecoveredOnRetryTest } from './verdict-fixture.ts';

bootFailureTest('a worker server that never boots', ({ workerServer }) => {
  expect(workerServer).toBeUndefined();
});

setupRecoveredOnRetryTest('a setup that completes only on its retry', ({ workerServer }) => {
  expect(workerServer.port).toBe(0);
});

bootedTest('a booted server and a body that fails an assertion', ({ workerServer }) => {
  expect(workerServer.port).toBe(1);
});

bootedTest('a booted server and a body that passes', ({ workerServer }) => {
  expect(workerServer.port).toBe(0);
});
