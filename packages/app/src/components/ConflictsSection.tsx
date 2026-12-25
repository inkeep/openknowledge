import { Trans, useLingui } from '@lingui/react/macro';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { useConflicts } from '@/hooks/use-conflicts';
import { currentRoute, pushRoute } from '@/lib/app-route';
import { hashFromDocOrArtifactName, isSameHash } from '@/lib/doc-hash';

function navigateToConflictedDoc(nextHash: string) {
  if (typeof window === 'undefined') return;
  if (!isSameHash(currentRoute(), nextHash)) {
    pushRoute(nextHash);
  }
}

export function ConflictsSection() {
  const { conflicts, loading } = useConflicts();
  const { t } = useLingui();

  if (loading) return null;

  if (conflicts.length === 0) return null;

  return (
    <section
      data-testid="conflicts-section"
      aria-label={t`Conflicted files`}
      className="border-b border-warning/30 px-2 py-2"
    >
      <header className="flex items-center justify-between px-2 pb-1.5">
        <span className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-warning">
          <AlertTriangle aria-hidden="true" className="size-3" />
          <Trans>Conflicts</Trans>
        </span>
        <span
          data-testid="conflicts-section-count"
          className="rounded-full bg-warning px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-background"
        >
          {conflicts.length}
        </span>
      </header>
      <ul className="flex flex-col gap-px">
        {conflicts.map((entry) => (
          <li key={entry.file}>
            <Button
              variant="ghost"
              size="sm"
              data-testid="conflicts-section-row"
              data-file={entry.file}
              title={entry.file}
              className="h-auto min-h-7 pointer-coarse:min-h-10 w-full items-start pointer-coarse:items-center justify-start gap-1.5 px-2 py-1.5 font-normal text-[13px] text-warning hover:bg-warning/10 hover:text-warning dark:hover:bg-warning/10"
              onClick={() => navigateToConflictedDoc(hashFromDocOrArtifactName(entry.documentPath))}
            >
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 pointer-coarse:mt-0 size-3.5 shrink-0"
              />
              <span className="min-w-0 text-start">
                <span className="block truncate">{entry.file}</span>
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
