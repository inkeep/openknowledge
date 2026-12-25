// oxlint-disable ok/no-raw-error-toast -- pre-rule backlog: toasts here show raw error text; delete this line once the file maps each failure to written copy. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-error-toast

import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { CancelledError } from '@tanstack/react-query';
import { useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useOpenSkill } from '@/hooks/use-open-skill';
import { useSkills } from '@/hooks/use-skills';
import { readFailureText } from '@/lib/brain-call-failure';
import { readSkillList } from '@/lib/data/skill-lists';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { skillNameSetsByScope } from '@/lib/skill-scope';
import { createSkill } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { showUnconfirmedSkillChange } from '@/lib/unconfirmed-change-toast';

export const DEFAULT_NEW_SKILL_DESCRIPTION = 'Describe what this skill does and when to use it.';

function showNameTaken(name: string) {
  toast.show({
    title: renderLocalizedMessage(msg({ message: 'A skill named {trimmed} already exists here' }), {
      trimmed: renderEntityName(name),
    }),
    tone: 'error',
  });
}

export function useCreateBlankSkill() {
  const { t } = useLingui();
  const skillsState = useSkills();
  const openSkill = useOpenSkill();
  const [creating, setCreating] = useState(false);

  async function createBlank(
    scope: SkillScope = 'project',
    opts?: { name?: string; description?: string },
  ): Promise<boolean> {
    if (creating) return false;
    let name = opts?.name?.trim() || 'new-skill';
    setCreating(true);
    const listKnown =
      skillsState.status === 'ready' &&
      !(scope === 'global' && (skillsState.machinePending || skillsState.machineError !== null));
    let taken = skillNameSetsByScope(skillsState.status === 'ready' ? skillsState.data : [])[scope];
    if (!listKnown) {
      try {
        taken = skillNameSetsByScope((await readSkillList(scope)).skills)[scope];
      } catch (error) {
        setCreating(false);
        if (error instanceof CancelledError) return false;
        toast.show({
          title: t`Couldn't create skill: ${readFailureText(error)}`,
          tone: 'error',
        });
        return false;
      }
    }
    if (opts?.name) {
      if (taken.has(name)) {
        setCreating(false);
        showNameTaken(name);
        return false;
      }
    } else {
      for (let i = 2; taken.has(name); i++) name = `new-skill-${i}`;
    }
    const description = opts?.description?.trim() || DEFAULT_NEW_SKILL_DESCRIPTION;
    const result = await createSkill({ scope, name, description });
    setCreating(false);
    if (!result.ok) {
      if (result.unconfirmed) showUnconfirmedSkillChange(name);
      else if (result.exists) showNameTaken(name);
      else toast.show({ title: t`Couldn't create skill: ${result.error}`, tone: 'error' });
      return false;
    }
    toast.show({
      title: renderLocalizedMessage(msg({ message: 'Skill {name} created' }), {
        name: renderEntityName(name),
      }),
      tone: 'success',
    });
    const openOptions = { path: result.path };
    openSkill(
      scope,
      name,
      scope === 'global' ? { ...openOptions, initialView: 'source' } : openOptions,
    );
    return true;
  }

  return { createBlank, creating };
}
