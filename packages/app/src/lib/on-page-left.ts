const LEAVING_SIGNALS = ['beforeunload', 'pagehide'] as const;
const SAVE_OPEN_FIELDS = 'openknowledge:save-open-fields';

export function saveOpenFields(): void {
  document.dispatchEvent(new Event(SAVE_OPEN_FIELDS));
}

export function onPageLeft(leave: () => void): () => void {
  const onHidden = () => {
    if (document.visibilityState === 'hidden') leave();
  };
  for (const signal of LEAVING_SIGNALS) window.addEventListener(signal, leave);
  document.addEventListener('visibilitychange', onHidden);
  document.addEventListener(SAVE_OPEN_FIELDS, leave);
  return () => {
    for (const signal of LEAVING_SIGNALS) window.removeEventListener(signal, leave);
    document.removeEventListener('visibilitychange', onHidden);
    document.removeEventListener(SAVE_OPEN_FIELDS, leave);
  };
}
