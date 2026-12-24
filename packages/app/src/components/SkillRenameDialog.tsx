import { SKILL_NAME_REGEX, type SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { Trans } from '@lingui/react/macro';
import { useEffect, useState } from 'react';
import { useRenameSkill } from '@/components/ManagedArtifactProperties';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Input } from '@/components/ui/input';
import { skillCopyHost } from '@/lib/skill-scope';

interface Props {
  skill: SkillsListEntry | null;
  existingNames: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onRenamed?: (name: string) => void;
}

export function SkillRenameDialog({ skill, existingNames, onOpenChange, onRenamed }: Props) {
  const renameSkill = useRenameSkill();
  const open = skill !== null;
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-seed only when the target skill changes, not on every keystroke.
  useEffect(() => {
    if (skill) setName(skill.name);
  }, [skill?.scope, skill?.name]);

  if (!skill) return null;

  const trimmed = name.trim();
  const unchanged = trimmed === skill.name;
  const hasSpace = /\s/.test(name);
  const tooLong = trimmed.length > 64;
  const invalid = trimmed === '' || !SKILL_NAME_REGEX.test(trimmed) || tooLong;
  const collides = !invalid && !unchanged && existingNames.has(trimmed);
  const canSave = !invalid && !collides && !unchanged && !saving;

  async function submit() {
    if (!skill || !canSave) return;
    setSaving(true);
    const host = skill.scope === 'project' ? skillCopyHost(skill) : undefined;
    const result = await renameSkill(
      { scope: skill.scope, name: skill.name, ...(host === undefined ? {} : { host }) },
      trimmed,
    );
    setSaving(false);
    if (!result.ok) return;
    onRenamed?.(trimmed);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onOpenChange(false))}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Rename skill</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Renames the folder on disk and the id agents use to invoke it.</Trans>
          </DialogDescription>
        </DialogHeader>
        <Field invalid={invalid || collides}>
          <FieldLabel>
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={64}
            className="font-mono"
          />
          <div role="status" className="empty:sr-only">
            {invalid && trimmed !== '' ? (
              <FieldError match role="none">
                {hasSpace ? (
                  <Trans>
                    No spaces — use <code className="font-mono">-</code> instead.
                  </Trans>
                ) : tooLong ? (
                  <Trans>Keep the name to 64 characters or fewer.</Trans>
                ) : (
                  <Trans>
                    Use lowercase letters, digits, and <code className="font-mono">-</code> only.
                  </Trans>
                )}
              </FieldError>
            ) : collides ? (
              <FieldError match role="none">
                <Trans>A skill with that name already exists.</Trans>
              </FieldError>
            ) : null}
          </div>
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={() => void submit()} disabled={!canSave}>
            {saving ? <Trans>Renaming</Trans> : <Trans>Rename</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
