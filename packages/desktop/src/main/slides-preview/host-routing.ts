export const PREVIEW_HOST = 'preview.localhost';
export const PREVIEW_ADDRESS = '127.0.0.1';

const RESOLVER_RULES = 'host-resolver-rules';
const LEGACY_HOST_RULES = 'host-rules';

export interface ChromiumSwitches {
  hasSwitch(name: string): boolean;
  getSwitchValue(name: string): string;
  appendSwitch(name: string, value: string): void;
}

export function routePreviewHostsToLoopback(switches: ChromiumSwitches): void {
  const configured = switches.hasSwitch(RESOLVER_RULES)
    ? switches.getSwitchValue(RESOLVER_RULES)
    : switches.getSwitchValue(LEGACY_HOST_RULES);
  const rules = [`MAP *.${PREVIEW_HOST} ${PREVIEW_ADDRESS}`, ...(configured ? [configured] : [])];
  switches.appendSwitch(RESOLVER_RULES, rules.join(', '));
}
