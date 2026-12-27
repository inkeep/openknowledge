import { z } from 'zod';

export const ICON_CLOSE_ASK = 'close-icon';

export const ICON_CONNECTED_REQUEST = 'icon-connected';

export const IconConnectedReplySchema = z.object({ connected: z.boolean() });

export type IconConnectedReply = z.infer<typeof IconConnectedReplySchema>;

export const TRAY_RECONNECT_MS = 5_000;
