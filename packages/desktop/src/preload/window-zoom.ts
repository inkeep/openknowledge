import { webFrame } from 'electron';

export function publishWindowZoom(): void {
  const publish = () => {
    document.documentElement.style.setProperty('--ok-window-zoom', `${webFrame.getZoomFactor()}`);
  };
  document.addEventListener('readystatechange', publish);
  window.addEventListener('resize', publish);
}
