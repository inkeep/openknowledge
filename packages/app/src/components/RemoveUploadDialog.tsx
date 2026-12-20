import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
  type useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName } from '@/components/entity-name';
import { assetFileName } from '@/lib/asset-file-name';
import { useAssetUploadStatus } from '@/lib/asset-upload-status';
import { removeDaemonUpload } from '@/lib/daemon-upload-actions';
import { renderLocalizedMessage } from '@/lib/render-localized-message';

type Removal = ReturnType<typeof useConfirmationRequest<string>>;

export function RemoveUploadDialog({ removal }: { removal: Removal }) {
  const { request } = removal;
  return request === null ? null : (
    <RemoveUploadConfirmation key={request.attempt} removal={removal} request={request} />
  );
}

function RemoveUploadConfirmation({
  removal: { close, settle },
  request,
}: {
  removal: Removal;
  request: ConfirmationRequest<string>;
}) {
  const { t } = useLingui();
  const relPath = request.target;
  const kept = useAssetUploadStatus(relPath)?.root === 'staging';
  const [page] = useState(
    () => request.trigger?.closest<HTMLElement>('[contenteditable="true"]') ?? null,
  );
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const asking = useRef(false);
  useEffect(() => {
    asking.current = true;
    return () => {
      asking.current = false;
    };
  }, []);
  useEffect(() => {
    if (!kept) settle();
  }, [kept, settle]);
  return (
    <ConfirmationDialog
      open={request.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={renderLocalizedMessage(msg({ message: 'Remove {name} from this computer?' }), {
        name: renderEntityName(assetFileName(relPath)),
      })}
      description={
        <Trans>
          This permanently deletes OpenKnowledge's copy of the file from this computer and takes it
          out of the pages you added it to.
        </Trans>
      }
      action={t`Remove`}
      pendingAction={t`Removing`}
      destructive
      pending={pending}
      failure={failure}
      onConfirm={() => {
        setPending(true);
        setFailure(null);
        void removeDaemonUpload(relPath).then((refusal) => {
          if (!asking.current) return;
          setPending(false);
          setFailure(refusal);
          if (refusal === null) settle();
        });
      }}
      finalFocus={() => (request.open ? page : confirmationReturnFocus(request, page))}
    />
  );
}
