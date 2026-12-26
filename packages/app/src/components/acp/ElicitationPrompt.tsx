import { CheckboxGroup } from '@base-ui/react/checkbox-group';
import {
  acceptedElicitationContent,
  type ElicitationContent,
  type ElicitationField,
  type ElicitationValue,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { plural, t } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldItem,
  FieldLabel,
} from '@/components/ui/base-field';
import { Label } from '@/components/ui/base-label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/base-radio-group';
import { Input } from '@/components/ui/input';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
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

function answerProblem(field: ElicitationField, draft: Draft): string | null {
  const answer = answers([field], draft);
  if (acceptedElicitationContent([field], answer) !== null) return null;
  const value = answer[field.key];
  switch (field.kind) {
    case 'choice':
    case 'boolean':
      return t`Choose an answer.`;
    case 'multi_choice': {
      const { minItems = 0, maxItems } = field;
      const chosen = Array.isArray(value) ? value.length : 0;
      return maxItems !== undefined && chosen > maxItems
        ? t`Choose ${maxItems} or fewer.`
        : t`Choose ${minItems} or more.`;
    }
    case 'text': {
      const { minLength = 0, maxLength } = field;
      if (typeof value !== 'string') return t`Enter an answer.`;
      return maxLength !== undefined && [...value].length > maxLength
        ? plural(maxLength, {
            one: 'Use # character or fewer.',
            other: 'Use # characters or fewer.',
          })
        : plural(minLength, {
            one: 'Use # character or more.',
            other: 'Use # characters or more.',
          });
    }
    case 'number': {
      const { minimum = Number.NEGATIVE_INFINITY, maximum } = field;
      if (typeof value !== 'number' || !Number.isFinite(value)) return t`Enter a number.`;
      if (field.integer && !Number.isInteger(value)) return t`Enter a whole number.`;
      return maximum !== undefined && value > maximum
        ? t`Enter ${maximum} or less.`
        : t`Enter ${minimum} or more.`;
    }
  }
}

function answerText(field: ElicitationField, value: ElicitationValue, yes: string, no: string) {
  if (typeof value === 'boolean') return value ? yes : no;
  const label = (v: string) =>
    field.kind === 'choice' || field.kind === 'multi_choice'
      ? (field.options.find((o) => o.value === v)?.label ?? v)
      : v;
  return Array.isArray(value) ? value.map(label).join(', ') : label(String(value));
}

type ElicitationOption = Extract<ElicitationField, { kind: 'choice' }>['options'][number];

function OptionLabel({ option, children }: { option: ElicitationOption; children: ReactNode }) {
  return (
    <FieldItem>
      <Label className="items-start font-normal">
        {children}
        <span>
          {option.label}
          {option.description !== undefined ? (
            <span className="block text-muted-foreground text-xs">{option.description}</span>
          ) : null}
        </span>
      </Label>
    </FieldItem>
  );
}

function FieldInput({
  field,
  value,
  onChange,
}: {
  field: ElicitationField;
  value: ElicitationValue | undefined;
  onChange: (value: ElicitationValue | undefined) => void;
}): ReactNode {
  switch (field.kind) {
    case 'choice':
      return (
        <RadioGroup
          value={typeof value === 'string' ? value : null}
          onValueChange={(next) => onChange(next ?? undefined)}
          aria-required={field.required}
        >
          {field.options.map((option) => (
            <OptionLabel key={option.value} option={option}>
              <RadioGroupItem value={option.value} className="mt-0.5" />
            </OptionLabel>
          ))}
        </RadioGroup>
      );
    case 'multi_choice':
      return (
        <CheckboxGroup
          value={Array.isArray(value) ? value : []}
          onValueChange={(next) => onChange(next)}
          className="grid min-w-0 gap-2"
        >
          {field.options.map((option) => (
            <OptionLabel key={option.value} option={option}>
              <Checkbox value={option.value} className="mt-0.5" />
            </OptionLabel>
          ))}
        </CheckboxGroup>
      );
    case 'boolean':
      return (
        <Label className="font-normal">
          <Checkbox checked={value === true} onCheckedChange={(checked) => onChange(checked)} />
          {field.label}
        </Label>
      );
    case 'number':
      return (
        <Input
          type="number"
          className="w-40"
          step={field.integer ? 1 : 'any'}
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
        />
      );
    case 'text':
      return (
        <Input
          aria-required={field.required}
          value={typeof value === 'string' ? value : ''}
          onValueChange={(next) => onChange(next === '' ? undefined : next)}
        />
      );
  }
}

export function ElicitationPrompt({
  item,
  threadId,
  actionable,
  onAnswered,
}: {
  item: RenderedElicitation;
  threadId: string;
  actionable: boolean;
  onAnswered?: () => void;
}): ReactNode {
  const { t } = useLingui();
  const client = useAgentThreadClient();
  const id = useId();
  const [draft, setDraft] = useState<Draft>(() => initialDraft(item.fields));
  const [showProblems, setShowProblems] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const pending = item.resolved === null;
  const live = pending && actionable;
  const content = acceptedElicitationContent(item.fields, answers(item.fields, draft));
  const submit = (answer: ElicitationContent) => {
    if (client.respondElicitation(threadId, item.requestId, { action: 'accept', content: answer }))
      onAnswered?.();
  };
  const respond = (action: 'decline' | 'cancel') => {
    if (client.respondElicitation(threadId, item.requestId, { action })) onAnswered?.();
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
          ref={formRef}
          noValidate
          aria-labelledby={`${id}-message`}
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!live) return;
            if (content !== null) {
              submit(content);
              return;
            }
            flushSync(() => setShowProblems(true));
            formRef.current
              ?.querySelector<HTMLElement>(
                ':is(input, [role="radio"], [role="checkbox"])[aria-invalid="true"]',
              )
              ?.focus();
          }}
        >
          {item.fields.map((field) => {
            const problem = live && showProblems ? answerProblem(field, draft) : null;
            return (
              <Field key={field.key} invalid={problem !== null} disabled={!live}>
                {field.kind === 'boolean' ? null : (
                  <FieldLabel>
                    {field.label}
                    {field.required ? null : (
                      <span className="font-normal text-muted-foreground"> {t`(optional)`}</span>
                    )}
                  </FieldLabel>
                )}
                {field.description !== undefined ? (
                  <FieldDescription>{field.description}</FieldDescription>
                ) : null}
                <FieldInput
                  field={field}
                  value={draft[field.key]}
                  onChange={(value) => setDraft((prev) => ({ ...prev, [field.key]: value }))}
                />
                {problem === null ? null : <FieldError match>{problem}</FieldError>}
              </Field>
            );
          })}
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
              <Button type="submit" size="sm" className="font-sans text-xs normal-case">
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
