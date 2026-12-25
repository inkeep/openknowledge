import type { z } from 'zod';
import type { VersionContributorSchema } from '../public-api/version-schemas.ts';
import type { ShadowContributor } from '../shadow-repo-layout.ts';

export type { ShadowContributor };

export interface TimelineRename {
  from: string;
  to: string;
}

export type VersionContributor = z.input<typeof VersionContributorSchema>;

export interface TimelineEntry {
  version: string;
  previousVersion: string | null;
  startedAt: string;
  endedAt: string;
  rename: TimelineRename | null;
  contributors: readonly [VersionContributor, ...VersionContributor[]];
  summaries: string[];
}
