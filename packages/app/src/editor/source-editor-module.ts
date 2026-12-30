import { lazyModule } from '@/lib/lazy-with-preload';

export const loadSourceEditorModule = lazyModule(() => import('./SourceEditor')).load;

export function preloadSourceEditorModule(): void {
  loadSourceEditorModule().catch(() => {});
}
