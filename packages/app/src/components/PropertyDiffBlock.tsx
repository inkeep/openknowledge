import { type FrontmatterValue, inferType } from '@inkeep/openknowledge-core/frontmatter/schema';
import type { PropertyChange } from '@inkeep/openknowledge-core/frontmatter-diff';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Minus, Pencil, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { PropertyDisclosure } from '@/components/PropertyDisclosure';
import { PropertyDisplayRow } from '@/components/PropertyDisplayRow';
import {
  ComplexValueWidget,
  isComplexValue,
  numberText,
  TYPE_ICON,
} from '@/components/PropertyWidgets';
import type { TimelinePropertyDelta } from '@/lib/use-timeline-entry-diff';

const MAX_RENDERED_CHANGES = 50;

const MAX_VALUE_CHARS = 200;

export function PropertyDiffBlock({
  delta,
  open,
  onOpenChange,
}: {
  delta: TimelinePropertyDelta;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const regions = delta.unparseable ?? delta.sourceOnly;
  if (regions) {
    return (
      <div data-property-change="" className="border-b border-border py-3">
        {delta.unparseable !== null && (
          <div className="property-panel editor-content-aligned">
            <p
              data-testid="property-diff-unparseable"
              className="mb-1.5 px-1 text-xs text-muted-foreground italic"
            >
              <Trans>
                The properties changed, but could not be compared — the YAML did not parse. Both
                versions are shown as written.
              </Trans>
            </p>
          </div>
        )}
        <PropertyDisclosure
          title={<Trans>Properties</Trans>}
          open={open}
          onOpenChange={onOpenChange}
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <RawRegion label={<Trans>Before</Trans>} text={regions.before} />
            <RawRegion label={<Trans>After</Trans>} text={regions.after} />
          </div>
        </PropertyDisclosure>
      </div>
    );
  }
  if (delta.changes.length === 0) return null;

  const shown = delta.changes.slice(0, MAX_RENDERED_CHANGES);
  const omitted = delta.changes.length - shown.length;

  return (
    <PropertyDisclosure
      title={<Trans>Properties</Trans>}
      count={delta.changes.length}
      testId="property-diff-block"
      className="border-b border-border py-3"
      open={open}
      onOpenChange={onOpenChange}
    >
      {shown.map((change) => (
        <PropertyChangeRow key={`${change.kind}-${change.key}`} change={change} />
      ))}
      {omitted > 0 && (
        <p className="px-2 pt-1 text-xs text-muted-foreground italic">
          <Plural
            value={omitted}
            one="# more property change not shown"
            other="# more property changes not shown"
          />
        </p>
      )}
    </PropertyDisclosure>
  );
}

function PropertyChangeRow({ change }: { change: PropertyChange }) {
  const { t } = useLingui();
  const subject = change.kind === 'removed' ? change.before : change.after;
  const TypeIcon = TYPE_ICON[inferType(subject)];
  const { KindIcon, kindLabel } =
    change.kind === 'added'
      ? { KindIcon: Plus, kindLabel: t`Added` }
      : change.kind === 'removed'
        ? { KindIcon: Minus, kindLabel: t`Removed` }
        : { KindIcon: Pencil, kindLabel: t`Changed` };

  return (
    <div
      data-property-change=""
      data-key={change.key}
      data-testid="property-diff-row"
      className="flex items-start gap-1"
    >
      <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground">
        <KindIcon aria-hidden="true" className="size-3.5" />
        <span className="sr-only">{kindLabel}</span>
      </span>
      <div className="min-w-0 flex-1">
        <PropertyDisplayRow
          icon={<TypeIcon aria-hidden="true" className="size-3.5" />}
          label={change.key}
          dataKey={change.key}
        >
          <ChangeValue change={change} />
        </PropertyDisplayRow>
      </div>
    </div>
  );
}

function ChangeValue({ change }: { change: PropertyChange }) {
  if (change.kind === 'added') return <ValueView value={change.after} keyName={change.key} />;
  if (change.kind === 'removed') {
    return <ValueView value={change.before} keyName={change.key} removed />;
  }
  const complex = isComplexValue(change.before) || isComplexValue(change.after);
  return (
    <div
      className={complex ? 'flex flex-col gap-1' : 'flex flex-wrap items-center gap-1.5'}
      data-testid="property-diff-change-pair"
    >
      <ValueView value={change.before} keyName={change.key} removed />
      <span aria-hidden="true" className="text-muted-foreground">
        →
      </span>
      <ValueView value={change.after} keyName={change.key} />
    </div>
  );
}

function ValueView({
  value,
  keyName,
  removed = false,
}: {
  value: FrontmatterValue;
  keyName: string;
  removed?: boolean;
}) {
  if (isComplexValue(value)) {
    return (
      <div className={removed ? 'text-muted-foreground line-through' : undefined}>
        <ComplexValueWidget keyName={keyName} value={value} />
      </div>
    );
  }
  const full = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string').join(', ')
    : typeof value === 'number'
      ? numberText(value)
      : String(value);
  const clipped = full.length > MAX_VALUE_CHARS;
  return (
    <span
      className={
        removed
          ? 'px-1 text-sm break-words text-muted-foreground line-through'
          : 'px-1 text-sm break-words'
      }
      title={clipped ? full : undefined}
      data-testid="property-diff-value"
    >
      {clipped ? `${full.slice(0, MAX_VALUE_CHARS)}…` : full}
    </span>
  );
}

function RawRegion({ label, text }: { label: ReactNode; text: string }) {
  return (
    <div>
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">{label}</h3>
      <pre className="rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
        {text === '' ? '—' : text}
      </pre>
    </div>
  );
}
