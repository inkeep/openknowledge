import * as z from 'zod';
import { DocumentPathSchema } from '../document-path.ts';
import {
  BrainIdentitySchema,
  CloudAccountRefSchema,
  CloudBrainIdentitySchema,
  CloudBrainIdSchema,
  CloudServerSchema,
  PlaceRefSchema,
} from '../names/schemas.ts';
import { NotificationSubjectSchema } from '../notifications/ids.ts';

const name = z.string().min(1);
const folder = z.string().min(1);

const AgentSessionDestinationSchema = z.object({
  kind: z.literal('agent-session'),
  agentSession: name,
});

export const BrainDestinationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('doc'), path: DocumentPathSchema, anchor: name.optional() }),
  z.object({ kind: z.literal('folder'), folder: name }),
  z.object({ kind: z.literal('thread'), thread: name }),
  AgentSessionDestinationSchema,
  z.object({ kind: z.literal('folder-sync') }),
]);
export type BrainDestination = z.output<typeof BrainDestinationSchema>;

export const ThisMacArrivalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('migrate-projects') }),
  z.object({ kind: z.literal('folder-not-a-brain'), folder }),
  z.object({ kind: z.literal('folder-needs-sign-in'), folder, brain: CloudBrainIdentitySchema }),
  z.object({ kind: z.literal('folder-unreadable'), folder }),
]);
export type ThisMacArrival = z.output<typeof ThisMacArrivalSchema>;

export const WindowTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('settings'),
    section: z
      .enum(['background-process', 'plugins', 'spelling', 'about', 'agent-connections'])
      .optional(),
    checkForUpdates: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal('brain'),
    brain: BrainIdentitySchema,
    destination: BrainDestinationSchema.optional(),
    reopenAfterMove: z.literal(true).optional(),
  }),
  z.object({ kind: z.literal('cloud-page'), server: CloudServerSchema, path: name }),
  z.object({
    kind: z.literal('notice'),
    account: CloudAccountRefSchema,
    workspaceId: z.string(),
    brainId: CloudBrainIdSchema.nullable(),
    subject: NotificationSubjectSchema,
  }),
  z.object({ kind: z.literal('this-mac-home'), arrival: ThisMacArrivalSchema }),
  z.object({
    kind: z.literal('home'),
    place: PlaceRefSchema,
    destination: AgentSessionDestinationSchema.optional(),
  }),
]);
export type WindowTarget = z.output<typeof WindowTargetSchema>;

export interface WindowTargetDelivery {
  readonly target: WindowTarget;
  readonly delivery: number;
}

export const ForgetRecentRequestSchema = z.strictObject({ brain: BrainIdentitySchema });
export type ForgetRecentRequest = z.output<typeof ForgetRecentRequestSchema>;

export const NameRecentsRequestSchema = z.strictObject({
  brains: z.array(z.strictObject({ brain: BrainIdentitySchema, name })),
});
export type NameRecentsRequest = z.output<typeof NameRecentsRequestSchema>;

export const RecentBrainEntrySchema = z.strictObject({
  brain: BrainIdentitySchema,
  name,
  folder: folder.nullable(),
});
export type RecentBrainEntry = z.output<typeof RecentBrainEntrySchema>;

export const LandingRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('take-target') }),
  z.strictObject({ kind: z.literal('target-not-followed'), delivery: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('open-window'), target: WindowTargetSchema }),
  z.strictObject({ kind: z.literal('recent-brains') }),
  z.strictObject({ kind: z.literal('forget-recent'), ...ForgetRecentRequestSchema.shape }),
  z.strictObject({ kind: z.literal('name-recents'), ...NameRecentsRequestSchema.shape }),
  z.strictObject({ kind: z.literal('land'), target: WindowTargetSchema }),
]);
export type LandingRequest = z.output<typeof LandingRequestSchema>;
export type LandingRequestInput = z.input<typeof LandingRequestSchema>;

export const LandingResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('take-target'),
    result: WindowTargetSchema.nullable(),
    tabs: z.object({ id: name, keep: z.array(name) }).optional(),
  }),
  z.object({ kind: z.literal('target-not-followed'), result: z.null() }),
  z.object({ kind: z.literal('open-window'), result: z.null() }),
  z.object({ kind: z.literal('recent-brains'), result: z.array(RecentBrainEntrySchema) }),
  z.object({ kind: z.literal('forget-recent'), result: z.null() }),
  z.object({ kind: z.literal('name-recents'), result: z.null() }),
  z.object({ kind: z.literal('land'), result: z.null() }),
]);
export type LandingResult = z.output<typeof LandingResultSchema>;
