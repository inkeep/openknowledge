import { pageEvent } from '@/lib/page-event';

export const { emit: notifySignInTerminalExited, subscribe: subscribeToSignInTerminalExits } =
  pageEvent<string>('openknowledge:sign-in-terminal-exit');
