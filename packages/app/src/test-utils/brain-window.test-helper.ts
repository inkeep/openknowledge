import { vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';

export function showBrainWindowInNode() {
  const shown = Object.assign(new EventTarget(), {
    location: new URL('http://localhost/'),
    history: { state: null },
  });
  vi.stubGlobal('window', shown);
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000009');
  return shown;
}
