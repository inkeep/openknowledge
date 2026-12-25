import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { skillFileNavigationTarget } from '@/components/navigation-targets';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Input } from '@/components/ui/input';
import { useDocumentContext } from '@/editor/DocumentContext';
import { globalSkillFileHost } from '@/hooks/use-reconcile-skill-tabs';
import { skillEntryFileLivePath } from '@/lib/managed-artifact-doc-name';
import { isValidBundleFilePath, withoutFinalDots } from '@/lib/skill-bundle-paths';
import { skillFileCopyHost } from '@/lib/skill-scope';
import { writeSkillFile } from '@/lib/skills-api';
import { toast } from '@/lib/toast';
import { showUnconfirmedSkillChange } from '@/lib/unconfirmed-change-toast';
import { useFileWriteKey } from '@/lib/use-file-write-key';
import { usePageActionPopup } from './page-action-interaction';

export interface SkillFileCreateTarget {
  skill: SkillsListEntry;
  prefix?: string;
}

function bundlePathProblem(trimmed: string): string | null {
  if (/\s/.test(trimmed)) return t`Spaces aren't allowed in the path`;
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '.' || seg === '..'))
    return t`The path can't leave the skill (no . or ..)`;
  if (segments.some((seg) => seg === '')) return t`Empty folder names aren't allowed (//)`;
  if (segments.length === 1 && trimmed.toLowerCase() === 'skill.md')
    return t`SKILL.md is managed by the skill itself — pick another name`;
  if (!isValidBundleFilePath(trimmed)) return t`Use a relative path inside the skill`;
  return null;
}

function attachmentTypeOf(path: string): string | null {
  if (isDocumentName(path)) return null;
  return /[^/](\.[^./]+)$/.exec(path)?.[1] ?? null;
}

export function SkillFileCreateDialog({
  target,
  onOpenChange,
}: {
  target: SkillFileCreateTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const { openTarget } = useDocumentContext();
  const inputRef = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState('');
  const write = useFileWriteKey();
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-seed only when the target changes, not on every keystroke.
  useEffect(() => {
    setRefused(null);
    if (target) setPath(target.prefix ?? 'references/');
  }, [target?.skill.scope, target?.skill.name, target?.prefix]);

  usePageActionPopup(target !== null);
  if (!target) return null;

  const trimmed = path.trim();
  const named = withoutFinalDots(trimmed);
  const basename = named.split('/').pop() ?? '';
  const incomplete = basename === '';
  const effective = incomplete || basename.includes('.') ? named : `${named}.md`;
  const fileType = target.skill.scope === 'project' ? attachmentTypeOf(effective) : null;
  const refusedMessage =
    refused !== effective
      ? null
      : fileType === null
        ? t`A file named ${effective} already exists in this skill.`
        : t`Unsupported file type: ${fileType}.`;
  const problem =
    incomplete && !trimmed.endsWith('.')
      ? null
      : (bundlePathProblem(incomplete ? trimmed : named) ?? refusedMessage);
  const invalid = incomplete || problem !== null;
  const canSave = !invalid && !saving;
  const folderPart = trimmed.includes('/') ? trimmed.split('/').slice(0, -1).join('/') : null;

  function refusePath() {
    setRefused(effective);
    inputRef.current?.focus();
  }

  async function submit() {
    if (!target || !canSave) return;
    if (fileType !== null) {
      refusePath();
      return;
    }
    const fileAttempt =
      target.skill.scope === 'project' ? write.begin(target, effective) : undefined;
    if (fileAttempt === null) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    const isMd = /\.mdx?$/i.test(effective);
    const host = skillFileCopyHost(target.skill);
    const result = await writeSkillFile({
      scope: target.skill.scope,
      ...(fileAttempt === undefined ? {} : { fileAttempt }),
      name: target.skill.name,
      host,
      path: effective,
      content: isMd ? `# ${fileNameTitle(effective.split('/').pop() ?? '')}\n` : '',
      createOnly: true,
    });
    setSaving(false);
    if (fileAttempt !== undefined) write.settleSkillWrite(fileAttempt, result);
    if (!result.ok && result.exists) {
      refusePath();
      return;
    }
    if (!result.ok && result.unconfirmed) {
      showUnconfirmedSkillChange(target.skill.name);
      return;
    }
    if (!result.ok) {
      const path = (
        <code className="font-mono" translate="no">
          {escapeNameForDisplay(effective)}
        </code>
      );
      toast.show({
        title: <Trans>Couldn't create {path}.</Trans>,
        description: result.noticeDescription,
        tone: 'error',
      });
      return;
    }
    const path = (
      <code className="font-mono" translate="no">
        {escapeNameForDisplay(result.path)}
      </code>
    );
    toast.show({ title: <Trans>Created {path}</Trans>, tone: 'success' });
    if (isMd && target.skill.scope === 'global') {
      openTarget(
        skillFileNavigationTarget({
          scope: 'global',
          name: target.skill.name,
          path: effective,
          initialView: 'source',
          host: globalSkillFileHost([], target.skill, effective),
        }),
      );
    } else if (isMd) {
      const documentPath = skillEntryFileLivePath(target.skill, effective);
      openTarget({ kind: 'doc', target: documentPath, documentPath });
    }
    onOpenChange(false);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onOpenChange(false);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <Trans>New skill file</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              A path inside the skill — any folder works (e.g. references/notes.md). Folders in the
              path are created for you.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <Field invalid={problem !== null}>
          <FieldLabel>
            <Trans>Path</Trans>
          </FieldLabel>
          <Input
            ref={inputRef}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="references/notes.md"
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
          />
          <div role="status" className="empty:sr-only">
            {problem !== null && (
              <FieldError match role="none">
                {problem}
              </FieldError>
            )}
          </div>
          {problem !== null ? null : incomplete && trimmed !== '' ? (
            <FieldDescription>
              <Trans>Add a file name (e.g. notes.md)</Trans>
            </FieldDescription>
          ) : effective !== trimmed ? (
            <FieldDescription>
              <Trans>
                Will be created as <span className="font-mono text-foreground/80">{effective}</span>
              </Trans>
            </FieldDescription>
          ) : folderPart ? (
            <FieldDescription>
              <Trans>
                Creates the <span className="font-mono text-foreground/80">{folderPart}/</span>{' '}
                folder
              </Trans>
            </FieldDescription>
          ) : null}
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={() => void submit()} disabled={!canSave}>
            {saving ? <Trans>Creating</Trans> : <Trans>Create</Trans>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
