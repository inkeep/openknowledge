import net from 'node:net';

const TIME_PER_ADDRESS_MS = 1_000;

export function allowSlowConnections(): void {
  net.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(net.getDefaultAutoSelectFamilyAttemptTimeout(), TIME_PER_ADDRESS_MS),
  );
}
