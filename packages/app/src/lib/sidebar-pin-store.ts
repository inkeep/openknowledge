import { localItem } from './browser-storage/web-storage.ts';
import type { Partition, SidebarSide, SidebarState } from './sidebar-partition.ts';
import { smartDefault } from './sidebar-partition.ts';

export const SIDEBAR_PINS_KEY = 'ok-sidebar-pins-v2';

const pinsItem = localItem(SIDEBAR_PINS_KEY, {
  per: 'app',
  because: 'personal layout preferences that follow the user into every project',
});

type PartitionSlots = Partial<Record<Partition, SidebarState>>;

export interface StoredPins {
  left?: PartitionSlots;
  right?: PartitionSlots;
}

function isSidebarState(v: unknown): v is SidebarState {
  return v === 'open' || v === 'collapsed';
}

function isPartitionKey(v: string): v is Partition {
  return v === 'above' || v === 'below' || v === 'embedded';
}

function isValidSlots(v: unknown): v is PartitionSlots {
  if (typeof v !== 'object' || v == null) return false;
  const obj = v as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!isPartitionKey(key)) return false;
    if (!isSidebarState(obj[key])) return false;
  }
  return true;
}

function parseStoredPins(raw: string): StoredPins {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed == null) return {};
  const obj = parsed as Record<string, unknown>;
  const result: StoredPins = {};
  if (isValidSlots(obj.left)) result.left = obj.left;
  if (isValidSlots(obj.right)) result.right = obj.right;
  return result;
}

export function readPins(): StoredPins {
  const raw = pinsItem.read();
  if (raw === null) return {};
  try {
    return parseStoredPins(raw);
  } catch {
    return {};
  }
}

export function resolveEffectiveState(
  side: SidebarSide,
  currentPartition: Partition,
  pins: StoredPins,
): SidebarState {
  return pins[side]?.[currentPartition] ?? smartDefault(currentPartition);
}

export function applyToggleAtEveryWidth(side: SidebarSide, newState: SidebarState): void {
  const pins = readPins();
  pins[side] = { above: newState, below: newState, embedded: newState };
  pinsItem.write(JSON.stringify(pins));
}

export function openIntentAfterPartitionChange(
  side: SidebarSide,
  partition: Partition,
  pins: StoredPins,
): boolean | undefined {
  const pinned = pins[side]?.[partition];
  if (pinned !== undefined) return pinned === 'open';
  return smartDefault(partition) === 'open' ? true : undefined;
}
