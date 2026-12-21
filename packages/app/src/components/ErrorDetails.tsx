import { useLingui } from '@lingui/react/macro';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/base-button';

export function ErrorDetails({ detail }: { readonly detail: string }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-1">
      <Button
        type="button"
        variant="link-muted"
        size="xs"
        className="h-auto p-0 focus-visible:outline-hidden"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((shown) => !shown)}
      >
        {open ? t`Hide details` : t`Show details`}
      </Button>
      <p id={id} hidden={!open} className="max-w-full wrap-anywhere whitespace-pre-wrap text-sm">
        {detail}
      </p>
    </div>
  );
}
