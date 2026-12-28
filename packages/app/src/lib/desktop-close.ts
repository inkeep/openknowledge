import { registerBrainScopeReset } from './brain-scope';

type Work = 'file' | 'uploads' | 'comments';
const unfinished = new Set<Work>();

export function holdDesktopClose(work: Work, held: boolean): void {
  if (typeof window === 'undefined' || !window.okDesktop?.cloud?.setCloseHeld) return;
  const wasHeld = unfinished.size > 0;
  if (held) unfinished.add(work);
  else unfinished.delete(work);
  const nowHeld = unfinished.size > 0;
  if (wasHeld !== nowHeld) void window.okDesktop.cloud.setCloseHeld(nowHeld);
}

registerBrainScopeReset(() => {
  if (unfinished.size) void window.okDesktop?.cloud?.setCloseHeld?.(false);
  unfinished.clear();
});
