/**
 * Precedent #no-hidden-content (all user content visible): children slot is ALWAYS rendered, never `display: none`
 * via React.
 */

import { useLingui } from '@lingui/react/macro';
import {
  AlertOctagon,
  AlertTriangle,
  BookOpen,
  Bug,
  ChevronDown,
  CircleCheck,
  CircleHelp,
  CircleX,
  ClipboardList,
  FlaskConical,
  Info,
  Lightbulb,
  ListTodo,
  type LucideIcon,
  MessageSquareWarning,
  Quote,
  Zap,
} from 'lucide-react';
import { InlinePropText } from './InlineTextEdit.tsx';
import { resolveLucideIcon } from './lucide-icon-allowlist.ts';
import { propertyChoices } from './property-labels.ts';

const TYPE_ICON: Record<CalloutType, LucideIcon> = {
  note: Info,
  tip: Lightbulb,
  important: MessageSquareWarning,
  warning: AlertTriangle,
  caution: AlertOctagon,
  abstract: ClipboardList,
  info: BookOpen,
  todo: ListTodo,
  success: CircleCheck,
  question: CircleHelp,
  failure: CircleX,
  danger: Zap,
  bug: Bug,
  example: FlaskConical,
  quote: Quote,
};

type CalloutType =
  | 'note'
  | 'tip'
  | 'important'
  | 'warning'
  | 'caution'
  | 'abstract'
  | 'info'
  | 'todo'
  | 'success'
  | 'question'
  | 'failure'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote';

interface CalloutProps {
  type?: CalloutType | string;
  title?: string;
  icon?: string;
  color?: string;
  collapsible?: boolean;
  defaultOpen?: boolean;
  children?: React.ReactNode;
}

function resolveIcon(icon: string | undefined, type: CalloutType): LucideIcon {
  return resolveLucideIcon(icon) ?? TYPE_ICON[type];
}

const ACCEPTED_TYPES: ReadonlySet<string> = new Set<CalloutType>([
  'note',
  'tip',
  'important',
  'warning',
  'caution',
  'abstract',
  'info',
  'todo',
  'success',
  'question',
  'failure',
  'danger',
  'bug',
  'example',
  'quote',
]);

function normalizeType(raw: CalloutType | string | undefined): CalloutType {
  if (typeof raw === 'string' && ACCEPTED_TYPES.has(raw)) return raw as CalloutType;
  return 'note';
}

export function Callout(props: CalloutProps) {
  const { t } = useLingui();
  const type = normalizeType(props.type);
  const choice = propertyChoices.get(type);
  const typeLabel = choice && t(choice);
  const Icon = resolveIcon(props.icon, type);
  const rootStyle: React.CSSProperties = props.color
    ? ({ ['--callout-type-color' as string]: props.color } as React.CSSProperties)
    : {};

  const header =
    props.title || Icon ? (
      <span className="callout-header" contentEditable={false}>
        <Icon size={16} className="callout-icon" aria-hidden="true" />
        <InlinePropText
          propName="title"
          value={props.title}
          className="callout-title"
          ariaLabel={t`Title`}
          placeholder={t`Add title`}
          summaryPlaceholder={props.collapsible ? typeLabel : undefined}
          insideSummary={props.collapsible === true}
        />
      </span>
    ) : null;

  if (props.collapsible) {
    const defaultOpen = props.defaultOpen ?? true;
    return (
      <details
        dir="auto"
        className="callout callout-collapsible"
        data-callout-type={type}
        open={defaultOpen}
        style={rootStyle}
      >
        <summary className="callout-summary" contentEditable={false}>
          {header}
          <ChevronDown size={16} className="callout-chevron" aria-hidden="true" />
        </summary>
        <div className="callout-body">{props.children}</div>
      </details>
    );
  }

  return (
    <div
      dir="auto"
      {...(props.title ? {} : { role: 'group', 'aria-label': typeLabel })}
      className="callout callout-static"
      data-callout-type={type}
      style={rootStyle}
    >
      {header}
      <div className="callout-body">{props.children}</div>
    </div>
  );
}
