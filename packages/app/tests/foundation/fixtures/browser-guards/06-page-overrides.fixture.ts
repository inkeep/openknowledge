import { afterAll, expect, test } from 'vitest';
import { cdp, commands } from 'vitest/browser';

afterAll(() => {
  throw new Error('thrown after the last test');
});

test('leaves a touch screen, forced colors, a time zone and a served file on', async () => {
  const session = cdp();
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'forced-colors', value: 'active' }],
  });
  await session.send('Emulation.setTimezoneOverride', { timezoneId: 'Etc/GMT+12' });
  await commands.servePathBytes({
    pathname: '/favicon.svg',
    contentType: 'image/svg+xml',
    body: 'left behind',
  });

  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(matchMedia('(forced-colors: active)').matches).toBe(true);
  expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Etc/GMT+12');
  expect(await (await fetch('/favicon.svg')).text()).toBe('left behind');
});
