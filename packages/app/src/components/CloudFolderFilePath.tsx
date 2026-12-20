import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { cn } from '@/lib/utils';

export function CloudFolderFilePath({
  path,
  className,
  ...attributes
}: {
  readonly path: string;
  readonly className?: string;
  readonly id?: string;
  readonly 'data-testid'?: string;
}) {
  const shown = escapeNameForDisplay(path);
  const slash = shown.lastIndexOf('/');
  return (
    <bdi
      {...attributes}
      dir="ltr"
      translate="no"
      className={cn('min-w-0 wrap-break-word', className)}
    >
      {slash === -1 ? null : (
        <span className="text-muted-foreground">{shown.slice(0, slash + 1)}</span>
      )}
      <span className="font-medium">{shown.slice(slash + 1)}</span>
    </bdi>
  );
}
