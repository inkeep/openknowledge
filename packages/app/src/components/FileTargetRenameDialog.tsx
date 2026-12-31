import { Trans } from '@lingui/react/macro';
import { type ComponentProps, useState } from 'react';
import { inlineDestination } from '@/components/file-tree-rename-validation';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/base-field';
import { Input } from '@/components/ui/input';
import { pathInputError, pathInputHint } from '@/lib/path-input-message';

interface FileTargetRenameDialogProps {
  currentName: string;
  isFolder: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (nextName: string) => void;
  finalFocus?: ComponentProps<typeof DialogContent>['finalFocus'];
}

export function FileTargetRenameDialog({
  currentName,
  isFolder,
  open,
  onOpenChange,
  onSave,
  finalFocus,
}: FileTargetRenameDialogProps) {
  const [name, setName] = useState(currentName);
  const result = inlineDestination(currentName, name, isFolder);
  const canSave = result.ok && result.path !== currentName;
  const hint = result.ok
    ? pathInputHint(result.path, result.path !== name)
    : pathInputError(result);

  function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    onOpenChange(false);
    onSave(result.path);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent finalFocus={finalFocus}>
        <form className="flex flex-col gap-6" onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              <Trans>Rename</Trans>
            </DialogTitle>
          </DialogHeader>
          <Field invalid={!result.ok}>
            <FieldLabel>
              <Trans>Name</Trans>
            </FieldLabel>
            <Input autoFocus value={name} onValueChange={setName} />
            <FieldDescription
              role="status"
              className="wrap-anywhere empty:sr-only data-invalid:text-destructive"
            >
              {hint}
            </FieldDescription>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!canSave}>
              <Trans>Save</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
