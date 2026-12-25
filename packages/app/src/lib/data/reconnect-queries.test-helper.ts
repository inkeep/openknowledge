import { onlineManager } from '@tanstack/react-query';

export function reconnectQueries(): void {
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
}
