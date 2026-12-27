import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { SkillCompanionBytes } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import { t } from '@lingui/core/macro';
import { connectBrainApi } from '@/lib/brain-api-support';
import { orReconnect, PageRefusal } from '@/lib/brain-call-failure';
import type { StoredSkillsList } from '@/lib/brain-skill-answers';
import { brainSkillOperations } from '@/lib/brain-skill-operations';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { deviceSkillOperations } from '@/lib/device-skill-operations';
import { deviceDetectedSkills, deviceSkills } from '@/lib/device-skills';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import type { BrainRequestScope } from '@/lib/public-api-client';

type SkillAnswers = PublicApiOutputs['brains']['skills'];

export interface SkillCopy {
  readonly name: string;
  readonly host: string | undefined;
}

export interface SkillFileRef extends SkillCopy {
  readonly path: string;
}

export interface SkillRename extends SkillCopy {
  readonly toName: string;
}

export interface NewSkill {
  readonly name: string;
  readonly description: string;
}

export interface SkillImport {
  readonly source: string;
  readonly skill?: string;
  readonly files?: { path: string; text: string }[];
  readonly companions?: SkillCompanionBytes[];
}

type SkillSaveTarget =
  | { kind: 'document'; id: string; ifMatch?: string }
  | { kind: 'asset'; id: string; ifMatch: string };

export interface SkillFileAttempt {
  readonly idempotencyKey: string;
  retry?: 'revalidate' | 'replay';
  directory?: string;
  save?: SkillSaveTarget;
  move?: { kind: 'document' | 'asset'; id: string; path: string };
}

export interface SkillFileSave extends SkillFileRef {
  readonly content: string;
  readonly base?: string;
  readonly createOnly?: true;
  readonly fileAttempt?: SkillFileAttempt;
}

export interface SkillFileMove extends SkillCopy {
  readonly from: string;
  readonly to: string;
  readonly fileAttempt?: SkillFileAttempt;
}

export type StoredSkillFile = { readonly assetPath: string };

export interface SkillFileText {
  readonly text: string;
  readonly revision?: string;
  readonly storedFile?: StoredSkillFile;
}

export interface MovedSkillFile {
  readonly from: string;
  readonly to: string;
  readonly fromDocumentPath?: string;
  readonly toDocumentPath?: string;
}

export interface SkillOperations {
  readonly list: () => Promise<StoredSkillsList>;
  readonly read: (name: string) => Promise<SkillAnswers['get']>;
  readonly record: (name: string) => Promise<Pick<SkillAnswers['get'], 'origin' | 'modified'>>;
  readonly folderOf: (name: string) => Promise<string | null>;
  readonly create: (skill: NewSkill) => Promise<Pick<SkillAnswers['replace'], 'path' | 'warnings'>>;
  readonly rename: (
    rename: SkillRename,
  ) => Promise<Pick<SkillAnswers['rename'], 'path' | 'warnings'>>;
  readonly duplicate: (
    copy: SkillRename,
  ) => Promise<Pick<SkillAnswers['duplicate'], 'name' | 'path'>>;
  readonly delete: (
    shown: SkillFileRef,
  ) => Promise<Pick<SkillAnswers['delete'], 'existed' | 'warnings'>>;
  readonly moveToAgents: (
    name: string,
  ) => Promise<Pick<SkillAnswers['moveToAgents'], 'symlinkedHosts' | 'warnings'>>;
  readonly import: (
    input: SkillImport,
  ) => Promise<Pick<SkillAnswers['import'], 'name' | 'path' | 'outcome' | 'warnings'>>;
  readonly reimport: (
    name: string,
  ) => Promise<Pick<SkillAnswers['reimport'], 'updated' | 'source' | 'warnings'>>;
  readonly readFile: (file: SkillFileRef) => Promise<SkillFileText>;
  readonly saveFile: (save: SkillFileSave) => Promise<{ readonly path: string }>;
  readonly deleteFile: (file: SkillFileRef) => Promise<{ readonly existed: boolean }>;
  readonly moveFile: (move: SkillFileMove) => Promise<MovedSkillFile>;
}

export type SayingWhichCopy<
  Call extends (...args: never[]) => unknown,
  Field extends keyof Parameters<Call>[0],
> = (
  input: Parameters<Call>[0] & Record<Field, Parameters<Call>[0][Field]>,
  options?: Parameters<Call>[1],
) => ReturnType<Call>;

export async function skillsIn(
  scope: SkillScope,
  { signal, requestScope }: { signal?: AbortSignal; requestScope?: BrainRequestScope } = {},
): Promise<SkillOperations> {
  const options = signal === undefined ? {} : { signal };
  if (scope === 'global') {
    const skills = deviceSkills();
    const detected = deviceDetectedSkills();
    if (skills === null || detected === null)
      throw new PageRefusal(501, 'feature-disabled', t`This action is unavailable on this server`);
    return deviceSkillOperations(skills, detected, options);
  }
  if (presentedPendingBrain() !== null)
    throw new PageRefusal(501, 'feature-disabled', brainSetupUnavailableCopy());
  const { api, brainId } = await orReconnect(() =>
    connectBrainApi('except-outputs', requestScope === undefined ? {} : { scope: requestScope }),
  );
  return brainSkillOperations({ api: api.brains, brainId, options, scope: requestScope });
}
