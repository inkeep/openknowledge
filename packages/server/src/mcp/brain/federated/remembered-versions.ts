import { formatDocumentVersion, parseDocumentVersion } from '@inkeep/openknowledge-core';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { shownInBoth } from '../../../bash/connection-views.ts';
import { DUPLICATE_WINDOW_MS } from '../../../storage/providers.ts';
import { type ShownVersions, shownVersionsOf } from '../shared/shown-versions.ts';

const MAX_REMEMBERED_VERSIONS = 10_000;
const MAX_SENT_VERSIONS = 200;

interface AgentInBrain {
  readonly session: string;
  readonly brainId: string;
}

interface RememberedVersion extends AgentInBrain {
  readonly path: string;
  readonly version: string;
  readonly at: number;
}

function joinedVersion(earlier: string | undefined, later: string): string {
  const [before, after] = [earlier && parseDocumentVersion(earlier), parseDocumentVersion(later)];
  if (!before || !after) return later;
  const joined = shownInBoth(before, after);
  return formatDocumentVersion(joined.epoch, joined.seq, joined);
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export class RememberedVersions {
  private readonly remembered = new Map<string, RememberedVersion>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  toldTo({ session, brainId }: AgentInBrain, command: string): ShownVersions | undefined {
    this.expire();
    const told = [...this.remembered.values()]
      .filter((entry) => entry.session === session && entry.brainId === brainId)
      .toReversed();
    const isNamed = ({ path }: RememberedVersion) => command.includes(fileName(path));
    const sent = [...told.filter(isNamed), ...told.filter((entry) => !isNamed(entry))];
    return sent.length === 0
      ? undefined
      : Object.fromEntries(
          sent.slice(0, MAX_SENT_VERSIONS).map(({ path, version }) => [path, version]),
        );
  }

  remember(agent: AgentInBrain, answer: CallToolResult): void {
    const at = this.now();
    for (const [path, version] of Object.entries(shownVersionsOf(answer._meta) ?? {})) {
      const key = JSON.stringify([agent.session, agent.brainId, path]);
      const earlier = this.remembered.get(key)?.version;
      const known = joinedVersion(earlier, version);
      if (known === earlier && version !== known) continue;
      this.remembered.delete(key);
      if (parseDocumentVersion(known)?.unshown) continue;
      this.remembered.set(key, { ...agent, path, version: known, at });
    }
    this.expire();
  }

  private expire(): void {
    const start = this.now() - DUPLICATE_WINDOW_MS;
    for (const [key, { at }] of this.remembered) {
      if (at > start && this.remembered.size <= MAX_REMEMBERED_VERSIONS) return;
      this.remembered.delete(key);
    }
  }
}
