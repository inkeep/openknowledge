import { useLingui } from '@lingui/react/macro';
import type { Node as PmNode } from '@tiptap/pm/model';
import { classifySeverity, componentNameFromReason, SEVERITY_STYLES } from '../utils/severity';

export function useRawMdxFallbackChrome(node: PmNode, editable: boolean) {
  const { t } = useLingui();
  const storedReason = (node.attrs.reason as string) || t`Parse failed`;
  const severity = classifySeverity(storedReason);
  const style = SEVERITY_STYLES[severity];
  const wellFormed = severity === 'info';
  const unregisteredComponentName = wellFormed ? componentNameFromReason(storedReason) : null;
  const isExpression = wellFormed && unregisteredComponentName === null;
  const unknownComponentLabel = unregisteredComponentName
    ? t`Unknown component: ${unregisteredComponentName}`
    : null;
  const reason = unknownComponentLabel ?? (isExpression ? t`expression` : storedReason);
  const editingLabel = wellFormed
    ? t`Editing MDX source: ${reason}`
    : t`Editing broken MDX source: ${reason}`;
  const readingLabel = wellFormed ? t`MDX source: ${reason}` : t`Broken MDX source: ${reason}`;
  const badge = (
    <span
      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${style.badgeClass}`}
      title={reason}
    >
      {isExpression ? reason : t(style.label)}
    </span>
  );
  return {
    severity,
    style,
    unknownComponentLabel,
    contentLabel: editable ? editingLabel : readingLabel,
    badge,
  };
}
