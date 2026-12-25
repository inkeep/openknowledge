import { AGENTS_SKILLS_ROOT } from '@inkeep/openknowledge-core/constants/skills';
import { SKILL_NAME_REGEX, type SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { DEFAULT_NEW_SKILL_DESCRIPTION } from '@/hooks/use-create-blank-skill';

export function NewSkillDialog({
  open,
  onOpenChange,
  scope,
  existingNames,
  busy,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: SkillScope;
  existingNames: ReadonlySet<string>;
  busy: boolean;
  onCreate: (input: { name: string; description: string }) => void;
}) {
  const { t } = useLingui();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const globalHome = `~/${AGENTS_SKILLS_ROOT}`;

  const [seededOpen, setSeededOpen] = useState(false);
  if (open !== seededOpen) {
    setSeededOpen(open);
    if (open) {
      let next = 'new-skill';
      for (let i = 2; existingNames.has(next); i++) next = `new-skill-${i}`;
      setName(next);
      setDescription('');
      setError(null);
    }
  }

  function validationError(candidate: string): string | null {
    const trimmed = candidate.trim();
    if (!trimmed) return t`Name cannot be empty`;
    if (trimmed.length > 64) return t`Keep the name to 64 characters or fewer.`;
    if (!SKILL_NAME_REGEX.test(trimmed)) return t`Use lowercase letters, numbers, and hyphens only`;
    if (existingNames.has(trimmed)) return t`A skill named "${trimmed}" already exists here`;
    return null;
  }

  function submit() {
    const trimmed = name.trim();
    const err = validationError(trimmed);
    if (err) {
      setError(err);
      nameRef.current?.focus();
      return;
    }
    onCreate({ name: trimmed, description: description.trim() || DEFAULT_NEW_SKILL_DESCRIPTION });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <Trans>New skill</Trans>
          </DialogTitle>
          <DialogDescription>
            {scope === 'global' ? (
              <Trans>
                Create a personal skill, available across every brain. It is saved in{' '}
                <code translate="no">{globalHome}</code>.
              </Trans>
            ) : (
              <Trans>
                Create a skill for this brain. It is saved in{' '}
                <code translate="no">{AGENTS_SKILLS_ROOT}</code>.
              </Trans>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <Field invalid={error !== null}>
            <FieldLabel>
              <Trans>Name</Trans>
            </FieldLabel>
            <Input
              ref={nameRef}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              placeholder="my-skill"
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {error === null ? null : <FieldError match>{error}</FieldError>}
          </Field>
          <Field>
            <FieldLabel>
              <Trans>Description</Trans>
            </FieldLabel>
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              placeholder={DEFAULT_NEW_SKILL_DESCRIPTION}
            />
            <FieldDescription>
              <Trans>Tells agents when to reach for this skill. You can edit it later.</Trans>
            </FieldDescription>
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={submit} disabled={busy || !name.trim()}>
            {busy ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
