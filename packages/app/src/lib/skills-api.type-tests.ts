import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { SayingWhichCopy } from './skill-operations';
import {
  deleteSkill,
  deleteSkillFile,
  duplicateSkill,
  loadSkillFileText,
  moveSkill,
  renameSkillFile,
  writeSkillFile,
} from './skills-api';

const skill = { scope: 'project', name: 'pdf' } as const;

export const callsThatForgetWhichCopy = {
  // @ts-expect-error a delete says which copy it means
  remove: () => deleteSkill('project', 'pdf', { path: '.agents/skills/pdf/SKILL.md' }),
  // @ts-expect-error a copy says which copy it starts from
  duplicate: () => duplicateSkill({ ...skill, existingNames: new Set() }),
  // @ts-expect-error a rename says which copy it renames
  rename: () => moveSkill({ scope: 'project', fromName: 'pdf', toName: 'pdf-2' }),
  // @ts-expect-error a file read says which copy it opens
  readFile: () => loadSkillFileText({ ...skill, path: 'a.md' }),
  // @ts-expect-error a file save says which copy it writes
  saveFile: () => writeSkillFile({ ...skill, path: 'a.md', content: '' }),
  // @ts-expect-error a file rename says which copy it changes
  moveFile: () => renameSkillFile({ ...skill, from: 'a.md', to: 'b.md' }),
  // @ts-expect-error a file delete says which copy it changes
  deleteFile: () => deleteSkillFile({ ...skill, path: 'a.md' }),
};

type DeviceRename = SayingWhichCopy<LocalEndpointClient['device']['skills']['rename'], 'host'>;
type BrainRename = SayingWhichCopy<PublicApiClient['brains']['skills']['rename'], 'folderId'>;

export const sendsThatForgetWhichCopy = {
  // @ts-expect-error a Global rename passes the host on
  device: (rename: DeviceRename) => rename({ name: 'pdf', toName: 'pdf-2' }),
  // @ts-expect-error a brain rename passes the folder on
  brain: (rename: BrainRename) => rename({ brainId: 'b1', name: 'pdf', toName: 'pdf-2' }),
};
