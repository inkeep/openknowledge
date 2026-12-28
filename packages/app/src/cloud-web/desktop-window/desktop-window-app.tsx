import { use } from 'react';
import { pageHistory } from '@/lib/app-route';
import { DesktopWindowRoot } from './DesktopWindowRoot';
import { startDesktopWindowPage } from './start-desktop-window';

const bridge = window.okDesktop;
if (bridge === undefined) throw new Error('A desktop window page loaded without its bridge.');

const started = startDesktopWindowPage(bridge, pageHistory, {
  fetch: (url, init) => window.fetch(url, init),
  WebSocket: window.WebSocket,
});

export function DesktopWindowApp() {
  return <DesktopWindowRoot start={use(started)} />;
}
