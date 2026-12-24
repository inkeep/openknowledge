import { expect, onTestFinished, test } from 'vitest';

const TEST_SERVER_AT_A_REFUSED_ADDRESS = `http://localhost.:${location.port}/`;

test('a request to a host outside loopback whose error the test catches', async () => {
  const outcome = await fetch(TEST_SERVER_AT_A_REFUSED_ADDRESS, { mode: 'no-cors' }).then(
    () => 'answered',
    () => 'failed',
  );
  expect(outcome).toBe('failed');
});

test('requests a host outside loopback in its own onTestFinished', () => {
  onTestFinished(async () => {
    await fetch('https://network-guard.example/teardown.json').catch(() => undefined);
  });
  expect(document.body).toBeDefined();
});

test('requests nothing after a test that did', () => {
  expect(document.body).toBeDefined();
});
