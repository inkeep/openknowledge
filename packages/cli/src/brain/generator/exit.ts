export const COMMAND_EXIT = 'openknowledge.open.failed';

export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 64,
  refused: 65,
  service: 69,
  retry: 75,
  outdated: 78,
  cancelled: 130,
  terminated: 143,
} as const;
