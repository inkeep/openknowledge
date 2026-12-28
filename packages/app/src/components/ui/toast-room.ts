export const TOAST_ROOM_CLASSES =
  'top-[calc(50%_-_var(--ok-toast-room,0px)_/_2)] max-h-[min(var(--ok-dialog-max-height,100dvh),calc(100dvh_-_2rem_-_var(--ok-toast-room,0px)))] transition-[top,max-height]';

export const TOAST_VIEWPORT_UNDER_DIALOG_CLASSES =
  'under-modal:[@media(max-width:600px)]:max-h-[min(50dvh,calc(100dvh_-_20rem))]';

export function publishToastRoom(viewport: HTMLElement): () => void {
  const style = document.head.appendChild(document.createElement('style'));
  const measure = () => {
    const rect = viewport.getBoundingClientRect();
    style.textContent =
      rect.height > 0
        ? `[data-slot$="dialog-portal"], [data-slot="recording-pill"] { --ok-toast-height: ${window.innerHeight - rect.top}px; }`
        : '';
  };
  const observer = new ResizeObserver(measure);
  observer.observe(viewport);
  measure();
  return () => {
    observer.disconnect();
    style.remove();
  };
}
