import {
  acceptedElicitationContent,
  type ElicitationContent,
  type ElicitationField,
  type ElicitationValue,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useId, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import { Label } from '@/components/ui/base-label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/base-radio-group';
import { Input } from '@/components/ui/input';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import type { RenderedElicitation } from '@/lib/acp/thread-event-model';
import { cn } from '@/lib/utils';

type Draft = Record<string, ElicitationValue | undefined>;

function initialDraft(fields: readonly ElicitationField[]): Draft {
  const draft: Draft = {};
  for (const field of fields) {
    if (field.default !== undefined) draft[field.key] = field.default;
    else if (field.kind === 'boolean' && field.required) draft[field.key] = false;
  }
  return draft;
}

function answers(fields: readonly ElicitationField[], draft: Draft) {
  const out: Record<string, ElicitationValue> = {};
  for (const field of fields) {
    const value =
      draft[field.key] ?? (field.kind === 'multi_choice' && field.required ? [] : undefined);
    if (value === undefined) continue;
    const emptyBelowMinimum =
      field.kind === 'multi_choice' &&
      Array.isArray(value) &&
      value.length === 0 &&
      (field.minItems ?? 0) > 0;
    if (!field.required && emptyBelowMinimum) continue;
    out[field.key] = value;
  }
  return out;
}

function answerText(field: ElicitationField, value: ElicitationValue, yes: string, no: string) {
  if (typeof value === 'boolean') return value ? yes : no;
  const label = (v: string) =>
    field.kind === 'choice' || field.kind === 'multi_choice'
      ? (field.options.find((o) => o.value === v)?.label ?? v)
      : v;
  return Array.isArray(value) ? value.map(label).join(', ') : label(String(value));
}

function FieldInput({
  field,
  id,
  describedBy,
  value,
  onChange,
  disabled,
}: {
  field: ElicitationField;
  id: string;
  describedBy: string | undefined;
  value: ElicitationValue | undefined;
  onChange: (value: ElicitationValue | undefined) => void;
  disabled: boolean;
}): ReactNode {
  switch (field.kind) {
    case 'choice':
      return (
        <RadioGroup
          value={typeof value === 'string' ? value : null}
          onValueChange={(next) => onChange(next ?? undefined)}
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy}
          aria-required={field.required}
          disabled={disabled}
        >
          {field.options.map((option, index) => (
            <Label
              key={option.value}
              htmlFor={`${id}-${index}`}
              className="items-start font-normal"
            >
              <RadioGroupItem id={`${id}-${index}`} value={option.value} className="mt-0.5" />
              <span>
                {option.label}
                {option.description !== undefined ? (
                  <span className="block text-muted-foreground text-xs">{option.description}</span>
                ) : null}
              </span>
            </Label>
          ))}
        </RadioGroup>
      );
    case 'multi_choice': {
      const selected = Array.isArray(value) ? value : [];
      return (
        <fieldset
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy}
          className="m-0 grid min-w-0 gap-2 border-0 p-0"
        >
          {field.options.map((option, index) => (
            <Label
              key={option.value}
              htmlFor={`${id}-${index}`}
              className="items-start font-normal"
            >
              <Checkbox
                id={`${id}-${index}`}
                checked={selected.includes(option.value)}
                onCheckedChange={(checked) =>
                  onChange(
                    checked
                      ? [...selected, option.value]
                      : selected.filter((v) => v !== option.value),
                  )
                }
                disabled={disabled}
                className="mt-0.5"
              />
              <span>
                {option.label}
                {option.description !== undefined ? (
                  <span className="block text-muted-foreground text-xs">{option.description}</span>
                ) : null}
              </span>
            </Label>
          ))}
        </fieldset>
      );
    }
    case 'boolean':
      return (
        <Label htmlFor={id} className="font-normal">
          <Checkbox
            id={id}
            checked={value === true}
            onCheckedChange={(checked) => onChange(checked)}
            aria-describedby={describedBy}
            disabled={disabled}
          />
          {field.label}
        </Label>
      );
    case 'number':
      return (
        <Input
          id={id}
          type="number"
          className="h-8 w-40 text-sm"
          step={field.integer ? 1 : 'any'}
          aria-describedby={describedBy}
          aria-required={field.required}
          min={field.minimum}
          max={field.maximum}
          value={typeof value === 'number' && !Number.isNaN(value) ? value : ''}
          onChange={(event) =>
            onChange(
              event.target.validity.badInput
                ? Number.NaN
                : event.target.value === ''
                  ? undefined
                  : event.target.valueAsNumber,
            )
          }
          disabled={disabled}
        />
      );
    case 'text':
      return (
        <Input
          id={id}
          className="h-8 text-sm"
          aria-describedby={describedBy}
          aria-required={field.required}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
          disabled={disabled}
        />
      );
  }
}

export function ElicitationPrompt({
  item,
  threadId,
  actionable,
}: {
  item: RenderedElicitation;
  threadId: string;
  actionable: boolean;
}): ReactNode {
  const { t } = useLingui();
  const client = getAgentThreadClient();
  const id = useId();
  const [draft, setDraft] = useState<Draft>(() => initialDraft(item.fields));
  const pending = item.resolved === null;
  const live = pending && actionable;
  const content = acceptedElicitationContent(item.fields, answers(item.fields, draft));
  const submit = (answer: ElicitationContent) => {
    client.respondElicitation(threadId, item.requestId, { action: 'accept', content: answer });
  };
  const respond = (action: 'decline' | 'cancel') => {
    client.respondElicitation(threadId, item.requestId, { action });
  };
  const answered = item.resolved?.action === 'accept' ? item.resolved.content : null;
  const outcome =
    item.resolved === null
      ? null
      : item.resolved.action === 'accept'
        ? t`Answered`
        : item.resolved.action === 'decline'
          ? t`Declined`
          : item.resolved.auto
            ? t`No answer was sent. This request is no longer active.`
            : t`Cancelled`;
  return (
    <div
      className={cn(
        'rounded-md border px-2.5 py-2 text-sm',
        live ? 'border-border bg-muted/30' : 'border-border/60',
      )}
      data-testid="agent-thread-elicitation"
    >
      <p id={`${id}-message`} className="mb-2 whitespace-pre-wrap font-medium">
        {item.message}
      </p>
      {answered !== null ? (
        <dl className="grid gap-1 text-xs">
          {item.fields.map((field) =>
            answered?.[field.key] === undefined ? null : (
              <div key={field.key} className="flex gap-1.5">
                <dt className="text-muted-foreground">{field.label}</dt>
                <dd>{answerText(field, answered[field.key], t`Yes`, t`No`)}</dd>
              </div>
            ),
          )}
        </dl>
      ) : pending ? (
        <form
          noValidate
          aria-labelledby={`${id}-message`}
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (live && content !== null) submit(content);
          }}
        >
          {item.fields.map((field, fieldIndex) => (
            <div key={field.key} className="grid gap-1.5">
              {field.kind === 'boolean' ? null : (
                <Label id={`${id}-${fieldIndex}-label`} htmlFor={`${id}-${fieldIndex}`}>
                  {field.label}
                  {field.required ? null : (
                    <span className="font-normal text-muted-foreground">{t`(optional)`}</span>
                  )}
                </Label>
              )}
              {field.description !== undefined ? (
                <p id={`${id}-${fieldIndex}-description`} className="text-muted-foreground text-xs">
                  {field.description}
                </p>
              ) : null}
              <FieldInput
                field={field}
                id={`${id}-${fieldIndex}`}
                describedBy={
                  field.description === undefined ? undefined : `${id}-${fieldIndex}-description`
                }
                value={draft[field.key]}
                onChange={(value) => setDraft((prev) => ({ ...prev, [field.key]: value }))}
                disabled={!live}
              />
            </div>
          ))}
          {live ? (
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="font-sans text-xs normal-case"
                onClick={() => respond('cancel')}
              >
                {t`Skip`}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="font-sans text-xs normal-case"
                onClick={() => respond('decline')}
              >
                {t`Decline`}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="font-sans text-xs normal-case"
                disabled={content === null}
              >
                {t`Submit`}
              </Button>
            </div>
          ) : (
            <p className="text-muted-foreground text-xs">{t`This request is no longer active.`}</p>
          )}
        </form>
      ) : null}
      {outcome !== null ? <p className="mt-1.5 text-muted-foreground text-xs">{outcome}</p> : null}
    </div>
  );
}
