// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import type { FrontmatterPlace } from '@inkeep/openknowledge-core/bridge';
import {
  type FrontmatterType,
  type FrontmatterValue,
  frontmatterValuesEqual,
} from '@inkeep/openknowledge-core/frontmatter/schema';
import {
  FRONTMATTER_TAG_GRAMMAR_HINT,
  FRONTMATTER_TAG_VALUE_RE,
  isValidFrontmatterTagValue,
} from '@inkeep/openknowledge-core/frontmatter/tags';
import { SUPPORTED_LOCALES, type SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import { localIsoDate } from '@inkeep/openknowledge-core/utils/local-iso-date';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { format, type Locale, parse, parseISO, setYear } from 'date-fns';
import { ar, bn, enUS, es, fr, hi, id, ko, pl, ptBR, ru, zhCN, zhTW } from 'date-fns/locale';
import {
  Braces,
  Calendar as CalendarIcon,
  Hash,
  List,
  Pencil,
  SquareCheck,
  Type,
  X,
} from 'lucide-react';
import {
  type ComponentProps,
  type FocusEvent,
  Suspense,
  type SyntheticEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { BareButton } from '@/components/ui/bare-button';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Input } from '@/components/ui/input';
import { PLAIN_FIELD_CLASS } from '@/components/ui/plain-field';
import { Textarea } from '@/components/ui/textarea';
import { dispatchTagClickEvent } from '@/editor/extensions/tag-click-plugin';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { isLeftForAnotherWindow } from '@/lib/left-for-another-window';
import { CURRENCY_NAMES, insertAsTyped, pasteRaisedFigures } from '@/lib/paste-raised-figures';
import { cn } from '@/lib/utils';
import { useEditStart } from './FrontmatterBindingContext';
import { PropertyInlineLinks } from './PropertyInlineLinks';
import { usePropertyDraft } from './property-draft';
import { hasInlineLinks } from './property-inline-link-tokens';

export type CommitOutcome = 'refused' | undefined;

export type CommitHandler<T> =
  | ((next: T, begunAt?: FrontmatterPlace) => void)
  | ((next: T, begunAt?: FrontmatterPlace) => CommitOutcome);

export interface CommonWidgetProps<T extends FrontmatterValue> {
  keyName: string;
  path?: FrontmatterPlace['path'];
  endsRow?: boolean;
  value: T;
  onCommit: CommitHandler<T>;
  onSubmit?: (next: T | null) => void;
  readOnly?: boolean;
  invalid?: boolean;
  describedBy?: string;
}

interface ClearableWidgetProps {
  onClear?: () => void;
}

export function TextWidget({
  path,
  endsRow = false,
  keyName,
  value,
  onCommit,
  onSubmit,
  readOnly = false,
  invalid,
  describedBy,
}: CommonWidgetProps<string>) {
  const { t } = useLingui();
  const { field, isDrafting } = usePropertyDraft(value, onCommit, {
    onSubmit:
      onSubmit &&
      ((text) => {
        if (text !== value) onCommit(text);
        onSubmit(text);
      }),
    path,
  });
  const [isEditing, setIsEditing] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (isEditing) {
      textareaRef.current?.focus();
      const el = textareaRef.current;
      if (el) el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [isEditing]);

  const trimmedValue = value.trim();
  const showsEditor = isEditing || hasFocus || isDrafting;
  const isPureUrl =
    !showsEditor && trimmedValue.length > 0 && /^https?:\/\/\S+$/i.test(trimmedValue);
  const hasMixedLinks = !showsEditor && !isPureUrl && hasInlineLinks(value);
  if (isPureUrl) {
    return (
      <div data-testid="link-widget" data-key={keyName} className="group flex items-center gap-1">
        <a
          href={value}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => dispatchExternalLinkClick(e, value)}
          onAuxClick={(e) => {
            if (e.button === 1) dispatchExternalLinkClick(e, value);
          }}
          aria-label={t`Open ${keyName} in browser`}
          title={value}
          className="block min-w-0 flex-1 truncate px-2 py-1 text-sm leading-tight text-link underline decoration-link/40 underline-offset-2 hover:decoration-link focus-visible:outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
        >
          {value}
        </a>
        {readOnly ? null : (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t`Edit ${keyName}`}
            onClick={() => setIsEditing(true)}
            data-testid="link-widget-edit"
            data-end-control={endsRow ? '' : undefined}
            className="text-muted-foreground/0 hover:text-foreground focus-visible:text-muted-foreground group-hover:text-muted-foreground/60"
          >
            <Pencil className="size-3.5" aria-hidden />
          </Button>
        )}
      </div>
    );
  }

  if (hasMixedLinks) {
    return (
      <div
        data-testid="mixed-link-widget"
        data-key={keyName}
        className="group flex items-center gap-1"
      >
        <div
          data-testid="mixed-link-widget-display"
          title={value}
          className="block min-w-0 flex-1 truncate px-2 py-1 text-sm leading-tight"
        >
          <PropertyInlineLinks text={value} />
        </div>
        {readOnly ? null : (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t`Edit ${keyName}`}
            onClick={() => setIsEditing(true)}
            data-testid="mixed-link-widget-edit"
            data-end-control={endsRow ? '' : undefined}
            className="text-muted-foreground/0 hover:text-foreground focus-visible:text-muted-foreground group-hover:text-muted-foreground/60"
          >
            <Pencil className="size-3.5" aria-hidden />
          </Button>
        )}
      </div>
    );
  }

  return (
    <Textarea
      ref={textareaRef}
      data-testid="text-widget"
      data-key={keyName}
      rows={1}
      {...field}
      readOnly={readOnly}
      placeholder={t`Empty`}
      aria-label={t`${keyName} value`}
      aria-invalid={invalid ? true : undefined}
      aria-describedby={describedBy}
      onFocus={() => setHasFocus(true)}
      onBlur={(event) => {
        if (!isLeftForAnotherWindow(event)) {
          setHasFocus(false);
          setIsEditing(false);
        }
        field.onBlur(event);
      }}
      className={cn(PLAIN_FIELD_CLASS, 'h-auto min-h-7 resize-none py-1 leading-tight')}
    />
  );
}

const NATIVE_DIGITS = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹०१२३४५६७८९০১২৩৪৫৬৭৮৯';
const DIRECTION_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const RAISED_DIGITS = '\u2070\u00b9\u00b2\u00b3\u2074-\u2079';
const RAISED_IN_UNIT = new RegExp(`(?<=\\p{L})[${RAISED_DIGITS}]`, 'gu');
const RAISED = new RegExp(`[${RAISED_DIGITS}]`, 'g');
const RAISED_CENTS = new RegExp(
  String.raw`(?<![\d.,]|\d )(\d[\d.,]*)([${RAISED_DIGITS}]{2})(?![${RAISED_DIGITS}])`,
);
const RAISED_BEHIND_A_SIGN = new RegExp(
  `(?<=\\d[.,])[${RAISED_DIGITS}]{1,2}(?![${RAISED_DIGITS}])`,
);
const BESIDE_THE_NUMBER = String.raw`(?:[^\d.,^(-]|(?<=\p{L})[.,]|(?<=/)\.)*`;
const ONE_NUMBER = new RegExp(
  String.raw`^${BESIDE_THE_NUMBER}(?:(?<!\p{L})(-)${BESIDE_THE_NUMBER})?([.,]?\d(?:.*?\d)??)(e[+-]?\d+)?(?!e(?!\p{L}))([^\d+-]*)$`,
  'isu',
);
const GROUPS_SET_APART = /^\d{1,3}(?:[ '’٬]\d{3})+(?!\d)/;
const PLAIN_NUMBER = /^(?:\d+\.?\d*|\.\d+)$/;
const PRICE_OR_MEASURE = /[\p{L}\p{Sc}]/u;
const DEGREES_OF_AN_ANGLE = /^\s*°\s*(?:$|(?:[NS]?[EWO]|[NS])(?!\p{L}))/iu;
const GROUPED_BY_DOTS = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const GROUPED_DIGITS = /^(?:\d+|\d{1,3}(?:[.,]\d{2,3})*[.,]\d{3})?$/;

const NUMBER_SCALES = new Set(
  [
    'k mn bn tn thousand thousands million billion trillion trillions lakh lakhs crore crores',
    'mil millón millones billón billones',
    'mille millier milliers millions milliard milliards billions md mds',
    'mi bi tri milhão milhões bilhão bilhões trilhão trilhões',
    'tsd mio mrd bio tausend millionen milliarde milliarden billionen',
    'rb jt ribu juta miliar triliun',
    'tys mln mld bln tysiąc tysiące tysięcy tysiąca milion miliona miliony milionów miliard miliarda miliardy miliardów bilion biliona biliony bilionów',
    'тыс млн млрд трлн тысяча тысячи тысяч миллион миллиона миллионов миллиард миллиарда миллиардов триллион триллиона триллионов',
    'ألف آلاف مليون ملايين مليار مليارات تريليون ترليون',
    'हजार हज़ार लाख करोड़ करोड अरब खरब नील मिलियन बिलियन ट्रिलियन',
    'হা লা শত কো হাজার লাখ লক্ষ কোটি মিলিয়ন বিলিয়ন ট্রিলিয়ন',
    'ہزار لاکھ کروڑ ارب کھرب ملین بلین ٹریلین',
  ].flatMap((words) => words.split(' ')),
);

const PLACE_VALUE =
  /^[\s.,]*(?:[十万萬亿億십천만억]|[百백](?![分帕분])|조(?!각)|[千兆](?![兆米瓦赫帕焦伏卡升安牛]|克(?![朗拉])|字[节節]|比特|位元))/u;

const CURRENCY_CODES = [...Intl.supportedValuesOf('currency'), 'CNH'].join('|');
const CENTS_BEHIND_A_CODE = new RegExp(
  String.raw`(?<!\p{L})(?:${CURRENCY_CODES})(?=[.,]\d\d?(?![.,]?\d|[ '’٬]\d{3}))`,
  'u',
);
const ATTACHED_CURRENCY = new RegExp(
  String.raw`(?<=[\p{L}\p{M}])(?:[A-Z]{1,2}\p{Sc}|(?:${CURRENCY_CODES})\b)|(?<=^\s*\p{L}{1,2})(?:usd|eur|gbp)\b`,
  'u',
);
const ARABIC_ABBREVIATION = String.raw`\p{Script=Arabic}\.\p{Script=Arabic}\.?`;
const MONEY = new RegExp(
  String.raw`\p{Sc}|${ARABIC_ABBREVIATION}|(?<!\p{Script=Latin})(?:${CURRENCY_CODES}|RMB|${CURRENCY_NAMES})(?!\p{Script=Latin})`,
  'u',
);
const LABEL_IN_FRONT = /^[^:：]*[:：]/u;
const MONEY_IN_FRONT = new RegExp(
  String.raw`(?<!\p{L})(?:(?:(?:AU|CA?|HK|NZ|SG?|US)\s|\p{Lu}{0,2})\p{Sc}(?:\p{Lu}{2})?|${ARABIC_ABBREVIATION}|(?:${CURRENCY_CODES}|RMB|${CURRENCY_NAMES})\.?)(?!\p{L})`,
  'gu',
);
const CHANGES_THE_NUMBER = /(?![+=|])[\p{L}\p{Sm}]/u;
const SCALES_ONLY_OF_MONEY = new Set(['m', 'mm', 'cr', 'l']);

function hasNumberScale(suffix: string, text: string, isDecimalComma: boolean): boolean {
  if (PLACE_VALUE.test(suffix)) return true;
  if (/^\s*[कअख]॰/u.test(suffix)) return true;
  const measure = suffix.replace(ATTACHED_CURRENCY, ' ');
  const unit = measure.match(/^[^\p{L}\p{M}/]*([\p{L}\p{M}]+)/u)?.[1];
  if (!unit || unit === 'CR') return false;
  if (/^(?:[MBT]|Cr)$/.test(unit)) return true;
  const word = unit.toLowerCase();
  const milesOrMinutes = isDecimalComma ? 'mn' : 'mi';
  if (SCALES_ONLY_OF_MONEY.has(word) || word === milesOrMinutes)
    return measure !== suffix || MONEY.test(text);
  return NUMBER_SCALES.has(word);
}

function decimalSignIn(text: string, isDecimalComma: boolean): string | undefined {
  const signs = text.match(/[.,]/g) ?? [];
  const last = signs.at(-1);
  if (signs.length === 1)
    return !isDecimalComma && /^[1-9]\d{0,2},\d{3}$/.test(text) ? undefined : last;
  return signs.every((sign) => sign === last) ? undefined : last;
}

function hasCents(currency: string): boolean {
  const { maximumFractionDigits = 0 } = new Intl.NumberFormat('en', {
    style: 'currency',
    currency,
  }).resolvedOptions();
  return maximumFractionDigits > 0;
}

function withCentsOnTheLine(input: string): string {
  const onTheLine = (figures: string) => figures.normalize('NFKC');
  const text = input.replace(RAISED_BEHIND_A_SIGN, onTheLine);
  if (!MONEY.test(text)) return text;
  return text.replace(
    RAISED_CENTS,
    (_, whole: string, cents: string) =>
      `${whole}${whole.includes('.') ? ',' : '.'}${onTheLine(cents)}`,
  );
}

const usesDecimalComma = () => (1.5).toLocaleString().includes(',');

export function parseNumberInput(
  input: string,
  isDecimalComma = usesDecimalComma(),
): number | null | undefined {
  const text = withCentsOnTheLine(input)
    .replace(RAISED_IN_UNIT, '')
    .replace(RAISED, '^$&')
    .normalize('NFKC')
    .replace(DIRECTION_MARKS, '')
    .replace(/[٠-٩۰-۹०-९০-৯]/g, (digit) => String(NATIVE_DIGITS.indexOf(digit) % 10))
    .replace(/٫/g, '.')
    .replace(/[−–]/g, '-')
    .replace(CENTS_BEHIND_A_CODE, (code) => (hasCents(code) ? `${code}0` : code))
    .trim();
  if (text === '') return null;
  const [, minus = '', entered, exponent = '', suffix = ''] = ONE_NUMBER.exec(text) ?? [];
  if (entered === undefined || hasNumberScale(suffix, text, isDecimalComma)) return undefined;
  const inFront = text.replace(MONEY_IN_FRONT, '').replace(/\d.*/s, '').replace(LABEL_IN_FRONT, '');
  if (CHANGES_THE_NUMBER.test(inFront)) return undefined;
  const isGroupedByDots =
    isDecimalComma &&
    !exponent &&
    !input.includes('٫') &&
    PRICE_OR_MEASURE.test(text) &&
    !DEGREES_OF_AN_ANGLE.test(suffix) &&
    GROUPED_BY_DOTS.test(entered);
  const digits = isGroupedByDots
    ? entered.replaceAll('.', '')
    : entered.replace(GROUPS_SET_APART, (groups) => groups.replace(/\D/g, ''));
  let written = digits;
  if (!PLAIN_NUMBER.test(digits)) {
    const decimal = decimalSignIn(digits, isDecimalComma);
    const [whole = '', fraction = '', ...rest] = decimal ? digits.split(decimal) : [digits];
    const isRead = GROUPED_DIGITS.test(whole) && /^\d*$/.test(fraction);
    if (!isRead || rest.length > 0) return undefined;
    written = whole.replace(/[.,]/g, '') + (fraction && `.${fraction}`);
  }
  const number = Number(minus + written + exponent);
  const losesDigits = /^\d+(?:\.0*)?$/.test(written + exponent) && !Number.isSafeInteger(number);
  return Number.isFinite(number) && !losesDigits ? number : undefined;
}

export function numberText(value: number): string {
  const text = String(value);
  return usesDecimalComma() ? text.replace('.', ',') : text;
}

function unfinishedEnd(typed: string, value: number): string {
  const text = typed.replace(',', '.');
  const saved = String(value);
  const end = text.startsWith(saved) ? text.slice(saved.length) : '';
  if (!/^(?:\.0*|0+)$/.test(end)) return '';
  return usesDecimalComma() ? end.replace('.', ',') : end;
}

function stepNumber(value: number, delta: number): number {
  const [mantissa = '', exponent = '0'] = String(value).split('e');
  const places = (mantissa.split('.')[1]?.length ?? 0) - Number(exponent);
  return Number((value + delta).toFixed(Math.min(Math.max(places, 0), 100)));
}

function insertAsOwnUndoStep(event: SyntheticEvent<HTMLInputElement>, text: string): void {
  const input = event.currentTarget;
  const endUndoStep = () => {
    const { selectionStart, selectionEnd } = input;
    input.select();
    input.setSelectionRange(selectionStart, selectionEnd);
  };
  endUndoStep();
  insertAsTyped(event, text);
  endUndoStep();
}

export function useInputLanguage(): SupportedLocale {
  const { i18n } = useLingui();
  return SUPPORTED_LOCALES.find((known) => known === i18n.locale) ?? 'en';
}

export function useValueHint(): (type: FrontmatterType) => string {
  const { t } = useLingui();
  const language = useInputLanguage();
  return (type) => {
    if (type === 'number') return t`Write a number like 1234.56 or 1234,56.`;
    if (type === 'date')
      return t`Write a date like ${{ example: formatDateForInput(parseDate(localIsoDate()), language) }}.`;
    return t`Write true or false.`;
  };
}

export function useTypeHint(announce: (message: string) => void) {
  const valueHint = useValueHint();
  const [hint, setHint] = useState<{
    readonly key: string;
    readonly value: FrontmatterValue;
    readonly type: FrontmatterType;
  } | null>(null);
  const hintOn = (key: string, value: FrontmatterValue): string | null =>
    hint?.key === key && frontmatterValuesEqual(hint.value, value) ? valueHint(hint.type) : null;
  return {
    rowMessage(key: string, value: FrontmatterValue, errors: Record<string, string>) {
      const error = Object.hasOwn(errors, key) && errors[key];
      return [error, hintOn(key, value)].filter(Boolean).join('\n') || null;
    },
    dropHint: () => setHint(null),
    giveHint(key: string, value: FrontmatterValue, type: FrontmatterType) {
      const message = valueHint(type);
      if (hintOn(key, value) === message) announce(message);
      setHint({ key, value, type });
    },
  };
}

export function NumberWidget({
  path,
  keyName,
  value,
  onCommit,
  onSubmit,
  onClear,
  readOnly = false,
  invalid,
  describedBy,
}: Omit<CommonWidgetProps<number>, 'value'> & ClearableWidgetProps & { value: number | null }) {
  const { t } = useLingui();
  const valueHint = useValueHint();
  const hintId = useId();
  const prior = useRef<number | null>(null);
  const [rejected, setRejected] = useState(false);
  const [unfinished, setUnfinished] = useState<{ value: number; end: string } | null>(null);
  const shown = value === null ? '' : numberText(value);
  const { field } = usePropertyDraft(
    shown,
    (text, begunAt, { start, written }, live) => {
      const next = parseNumberInput(text);
      if (next === undefined) return 'refused';
      if (next === null) return onClear?.();
      const current = path ? live : value;
      if (next === current) return { written: current === written ? written : undefined };
      if (!onSubmit && numberText(next) === start && (written === undefined || current !== written))
        return;
      if (onCommit(next, begunAt) === 'refused') return 'refused';
      return { written: next };
    },
    {
      onSubmit:
        onSubmit &&
        ((text) => {
          const parsed = text === shown ? value : parseNumberInput(text);
          if (parsed === undefined) return;
          if (parsed !== null && parsed !== value) onCommit(parsed);
          onSubmit(parsed);
        }),
      path,
      keepsOwnText: true,
    },
  );
  const parsed = field.value === shown ? value : parseNumberInput(field.value);
  const end = unfinished?.value === value ? unfinished.end : '';
  function reject() {
    if (onClear && value !== null) prior.current = value;
    onClear?.();
    setRejected(true);
  }
  function leave(event: FocusEvent<HTMLInputElement>) {
    if (!isLeftForAnotherWindow(event)) {
      const isInDialog = event.relatedTarget?.closest('[data-slot="dialog-content"]');
      const typed = event.currentTarget.value;
      setUnfinished(
        isInDialog && typeof parsed === 'number'
          ? { value: parsed, end: unfinishedEnd(typed, parsed) }
          : null,
      );
    }
    field.onBlur(event);
  }
  return (
    <>
      <Input
        data-testid="number-widget"
        data-key={keyName}
        type="text"
        role="spinbutton"
        {...field}
        value={field.value + end}
        readOnly={readOnly}
        aria-label={t`${keyName} value`}
        aria-valuenow={parsed ?? undefined}
        aria-invalid={rejected || invalid ? true : undefined}
        aria-describedby={`${rejected ? hintId : ''} ${describedBy ?? ''}`.trim() || undefined}
        onBlur={parsed === undefined ? reject : leave}
        onChange={(e) => {
          setRejected(false);
          setUnfinished(null);
          if (!e.target.value.trim()) prior.current = null;
          field.onChange(e);
        }}
        onPaste={(e) => {
          if (readOnly) return;
          pasteRaisedFigures(e, { setsNotesApart: true });
          const pasted = e.clipboardData.getData('text/plain');
          if (e.defaultPrevented || !/[\r\n]/.test(pasted)) return;
          insertAsOwnUndoStep(e, pasted.trim().replace(/[\r\n]+/g, '\t'));
        }}
        onKeyDown={(e) => {
          if (readOnly) return;
          if (e.key === 'Escape') {
            setRejected(false);
            if (value === null && prior.current !== null) onCommit(prior.current);
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            if (parsed === undefined) return;
            e.currentTarget.select();
            const next = stepNumber(parsed ?? 0, e.key === 'ArrowUp' ? 1 : -1);
            insertAsOwnUndoStep(e, numberText(next));
          } else if (e.key === 'Enter' && parsed === undefined) {
            e.preventDefault();
            reject();
          } else field.onKeyDown(e);
        }}
        className={cn(PLAIN_FIELD_CLASS, 'aria-invalid:text-destructive')}
      />
      {rejected && (
        <div id={hintId} role="alert" className="px-2 pt-0.5 text-xs text-destructive">
          {valueHint('number')}
        </div>
      )}
    </>
  );
}

export function BooleanWidget({
  keyName,
  value,
  onCommit,
  readOnly = false,
}: CommonWidgetProps<boolean>) {
  const { t } = useLingui();
  return (
    <div className="flex h-7 items-center px-2">
      <Checkbox
        data-testid="boolean-widget"
        data-key={keyName}
        checked={value}
        disabled={readOnly}
        onCheckedChange={(next) => onCommit(next === true)}
        aria-label={t`${keyName} value`}
        className="size-5 rounded-full"
      />
    </div>
  );
}

const Calendar = lazyWithPreload(() =>
  import('@/components/ui/calendar').then((m) => ({ default: m.Calendar })),
);

export function DateWidget({
  endsRow = false,
  keyName,
  value,
  onCommit,
  onSubmit,
  onClear,
  readOnly = false,
  invalid,
  describedBy,
}: CommonWidgetProps<string> & ClearableWidgetProps) {
  const { t, i18n } = useLingui();
  const language = useInputLanguage();
  const valueHint = useValueHint();
  const readDate = (text: string) => parseFromInput(text, language);
  const date = parseDate(value);
  const [month, setMonth] = useState<Date | undefined>(date);
  const [open, setOpen] = useState(false);
  const [lastValue, setLastValue] = useState(value);
  const priorDate = useRef<Date>(undefined);
  const hintId = useId();
  const { begunAt, begin } = useEditStart();

  function commitDate(
    next: Date | undefined,
    place?: FrontmatterPlace,
  ): ReturnType<typeof onCommit> {
    if (!next) {
      if (onClear && date) priorDate.current = date;
      onClear?.();
      return 'refused';
    }
    priorDate.current = undefined;
    const iso = format(next, 'yyyy-MM-dd');
    return iso !== value ? onCommit(iso, place) : undefined;
  }

  const { field, dropRefused, isRefused, save } = usePropertyDraft(
    formatDateForInput(date, language),
    (text, place) => (text.trim() === '' ? onClear?.() : commitDate(readDate(text), place)),
    {
      onSubmit:
        onSubmit &&
        ((text) => {
          const typed = readDate(text);
          if (typed) {
            commitDate(typed);
            onSubmit(format(typed, 'yyyy-MM-dd'));
          } else if (text.trim() === '') onSubmit(null);
        }),
      asSaved: (text) => formatDateForInput(text.trim() ? readDate(text) : date, language),
    },
  );

  const draftRejected = isRefused && !readDate(field.value);

  if (value !== lastValue) {
    setLastValue(value);
    if (date) setMonth(date);
    if (draftRejected && (date || !onClear)) dropRefused();
  }

  function changeOpen(next: boolean) {
    if (next) begin();
    setOpen(next);
  }

  function handleCalendarSelect(selected: Date) {
    if (commitDate(selected, begunAt.current) !== 'refused') dropRefused();
    setOpen(false);
  }

  return (
    <div data-testid="date-widget" data-key={keyName} className="relative flex flex-wrap">
      <Input
        type="text"
        {...field}
        readOnly={readOnly}
        placeholder={t`Empty`}
        aria-label={t`${keyName} value`}
        aria-invalid={draftRejected || invalid ? true : undefined}
        aria-describedby={`${draftRejected ? hintId : ''} ${describedBy ?? ''}`.trim() || undefined}
        onPaste={(e) => pasteRaisedFigures(e, { setsNotesApart: true })}
        onChange={(e) => {
          field.onChange(e);
          if (e.target.value.trim() === '') priorDate.current = undefined;
          const parsed = readDate(e.target.value);
          if (parsed) setMonth(parsed);
        }}
        onBlur={(event) => {
          setMonth(date ?? priorDate.current);
          field.onBlur(event);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !date && priorDate.current) commitDate(priorDate.current);
          if (e.key === 'ArrowDown' && !readOnly) {
            e.preventDefault();
            changeOpen(true);
          } else if (e.key === 'Enter' && field.value.trim() && !readDate(field.value)) {
            e.preventDefault();
            save();
          } else field.onKeyDown(e);
        }}
        className={cn(PLAIN_FIELD_CLASS, 'pe-7 aria-invalid:text-destructive')}
      />
      {readOnly ? null : (
        <Popover open={open} onOpenChange={changeOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t`Open date picker for ${keyName}`}
                data-end-control={endsRow ? '' : undefined}
                className="absolute end-0 top-0.5 size-6 p-0 text-muted-foreground hover:bg-muted hover:text-foreground"
              />
            }
          >
            <CalendarIcon className="size-3.5" />
          </PopoverTrigger>
          <PopoverContent className="w-auto overflow-hidden p-0" align="end" aria-label={keyName}>
            <Suspense fallback={<div className="h-[19rem] w-[17rem]" />}>
              <Calendar
                mode="single"
                required
                locale={{ code: i18n.locale }}
                formatters={{
                  formatCaption: (shown) => monthAndYear(shown, i18n.locale),
                  formatWeekdayName: (day) => weekdayHeading(day, i18n.locale),
                }}
                labels={{
                  labelGrid: (shown) => monthAndYear(shown, i18n.locale),
                  labelDayButton: (day, { today, selected }) =>
                    [
                      today && t`Today`,
                      day.toLocaleDateString(i18n.locale, { dateStyle: 'full' }),
                      selected && t`Selected`,
                    ]
                      .filter(Boolean)
                      .join(', '),
                  labelNav: () => t`Month`,
                  labelPrevious: () => t`Previous month`,
                  labelNext: () => t`Next month`,
                  labelMonthDropdown: () => t`Month`,
                  labelYearDropdown: () => t`Year`,
                }}
                weekStartsOn={FIRST_WEEKDAY[language]}
                {...calendarRange(month)}
                selected={date}
                month={month}
                onMonthChange={setMonth}
                onSelect={handleCalendarSelect}
                captionLayout="dropdown"
              />
            </Suspense>
          </PopoverContent>
        </Popover>
      )}
      {draftRejected && (
        <span id={hintId} role="alert" className="w-full px-2 pt-0.5 text-xs text-destructive">
          {valueHint('date')}
        </span>
      )}
    </div>
  );
}

function monthAndYear(shown: Date, locale: string): string {
  return shown.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
}

function weekdayHeading(day: Date, locale: string): string {
  if (locale === 'en') return format(day, 'EEEEEE');
  return day.toLocaleDateString(locale, { weekday: locale === 'ur' ? 'short' : 'narrow' });
}

const FIRST_WEEKDAY: Readonly<Record<SupportedLocale, 0 | 1 | 6>> = {
  ar: 6,
  bn: 0,
  en: 0,
  es: 1,
  fr: 1,
  hi: 0,
  id: 0,
  ko: 0,
  pl: 1,
  'pt-BR': 0,
  ru: 1,
  ur: 0,
  'zh-Hans': 1,
  'zh-Hant': 0,
};

const CALENDAR_YEARS_EACH_WAY = 100;
const FIRST_FOUR_DIGIT_YEAR = 1;
const LAST_FOUR_DIGIT_YEAR = 9999;

function calendarRange(shown: Date | undefined): { startMonth: Date; endMonth: Date } {
  const thisYear = new Date().getFullYear();
  const shownYear = shown?.getFullYear() ?? thisYear;
  const firstYear = Math.min(thisYear, shownYear) - CALENDAR_YEARS_EACH_WAY;
  const lastYear = Math.max(thisYear, shownYear) + CALENDAR_YEARS_EACH_WAY;
  return {
    startMonth: setYear(new Date(2000, 0, 1), Math.max(firstYear, FIRST_FOUR_DIGIT_YEAR)),
    endMonth: setYear(new Date(2000, 11, 1), Math.min(lastYear, LAST_FOUR_DIGIT_YEAR)),
  };
}

const DATE_LOCALES: Record<SupportedLocale, Locale | undefined> = {
  ar,
  bn,
  en: enUS,
  es,
  fr,
  hi,
  id,
  ko,
  pl,
  'pt-BR': ptBR,
  ru,
  ur: undefined,
  'zh-Hans': zhCN,
  'zh-Hant': zhTW,
};

function parseDate(value: string): Date | undefined {
  if (!value) return undefined;
  const d = parseISO(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function formatDateForInput(date: Date | undefined, language: SupportedLocale): string {
  if (!date) return '';
  const locale = DATE_LOCALES[language];
  if (!locale || language === 'bn') return format(date, 'd/M/yyyy');
  if (language === 'hi') return format(date, 'P', { locale });
  const form = locale.formatLong.date({ width: 'medium' }).replace(/y+/, 'yyyy');
  return format(date, form, { locale });
}

const LOCAL_DIGITS = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹०१२३४५६७८९০১২৩৪৫৬৭৮৯';

const ENGLISH_MONTH_FORMS = [
  [/^[a-z]{3,} \d{1,2},? (\d{2}|\d{4})$/i, 'MMMM d '],
  [/^\d{1,2} [a-z]{3,},? (\d{2}|\d{4})$/i, 'd MMMM '],
] as const;

export function parseFromInput(input: string, language: SupportedLocale = 'en'): Date | undefined {
  const trimmed = input.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  const text = trimmed
    .replace(/[\u061c\u200e\u200f]/g, '')
    .replaceAll('\u09af\u09bc', '\u09df')
    .replace(/[٠-٩۰-۹०-९০-৯]/g, (digit) => String(LOCAL_DIGITS.indexOf(digit) % 10));
  const reference = new Date();
  const locale = DATE_LOCALES[language];
  const short =
    !locale || language === 'bn' ? 'd/M/yyyy' : locale.formatLong.date({ width: 'short' });
  const yearFirst = short.startsWith('y');
  const year = (yearFirst ? /^\d{2}(?:\d{2})?\b/ : /\b\d{2}(?:\d{2})?(?=\D*$)/).exec(text);
  const forms = new Set<string>();
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(text)) forms.add('yyyy-MM-dd');
  if (year) {
    const token = 'y'.repeat(year[0].length);
    const local = short.replace(/y+/, token);
    forms.add(local);
    forms.add(local.replace(/[.-]/g, '/'));
    forms.add(local.replace(/[./]/g, '-'));
    if (language === 'ko') forms.add(`${token}. M. d.`);
    const namesMonth = /\p{L}[\p{L}\p{M}]/u.test(text.replaceAll(' de ', ' '));
    if (locale && language !== 'en' && (yearFirst || namesMonth)) {
      for (const width of ['medium', 'long'] as const) {
        const form = locale.formatLong.date({ width }).replace(/y+/, token);
        forms.add(form);
        forms.add(form.replace('do', 'd').replace(" 'г.'", ''));
      }
      if (language === 'hi' || language === 'bn') {
        forms.add(`d MMMM ${token}`);
        forms.add(`d MMMM, ${token}`);
      }
    }
  }
  for (const form of forms) {
    const d = parse(text, form, reference, { locale });
    if (!Number.isNaN(d.getTime())) return d;
  }
  const english = text.replace(/(?<=[a-z]{3})\.(?=[ ,])/i, '').replace(/\bsept\b/i, 'Sep');
  for (const [shape, form] of ENGLISH_MONTH_FORMS) {
    const match = shape.exec(english);
    if (!match) continue;
    const d = parse(english.replace(',', ''), form + 'y'.repeat(match[1]?.length ?? 0), reference);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return undefined;
}

export function ListWidget({
  keyName,
  value,
  onCommit,
  readOnly = false,
  unsaved = false,
  invalid,
  describedBy,
}: CommonWidgetProps<string[]> & { readonly unsaved?: boolean }) {
  const { t } = useLingui();
  const isTagsField = !unsaved && keyName === 'tags';
  const isInvalidTag = (text: string) => isTagsField && !isValidFrontmatterTagValue(text.trim());
  const { field, isDrafting, isRefused, save, renew } = usePropertyDraft('', (text, begunAt) => {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    if (isInvalidTag(trimmed)) return 'refused';
    const normalized = isTagsField && trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
    return onCommit([...value, normalized], begunAt) === 'refused' ? 'refused' : 'added';
  });
  const draftRejected = isRefused && isInvalidTag(field.value);
  function removeChip(index: number) {
    const next = value.slice();
    next.splice(index, 1);
    if (onCommit(next) !== 'refused') renew();
  }
  return (
    <div
      data-testid="list-widget"
      data-key={keyName}
      className="flex min-h-7 w-full min-w-0 flex-wrap items-center gap-1 rounded-md px-2 py-1 focus-within:bg-background"
    >
      {value.map((chip, i) => {
        const renderAsTag = isTagsField && FRONTMATTER_TAG_VALUE_RE.test(chip);
        const renderAsInvalidTag = isTagsField && !renderAsTag;
        const chipBody = (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: chips are positional; user reorders via add/remove
            key={`${i}-${chip}`}
            data-testid="list-chip"
            data-index={i}
            data-tag-invalid={renderAsInvalidTag ? 'true' : undefined}
            className={cn(
              'inline-flex max-w-full min-w-0 items-center break-all text-1sm gap-0.5 rounded-xl py-0.5 pl-2 pr-1.5 transition-colors',
              renderAsTag &&
                'bg-primary/10 font-medium text-primary-on-tint has-[button[data-tag]:hover]:bg-primary/20 has-[button[data-tag]:active]:bg-primary/25',
              renderAsInvalidTag &&
                'bg-destructive/10 font-medium text-destructive ring-1 ring-destructive/40',
              !renderAsTag && !renderAsInvalidTag && 'bg-muted',
            )}
          >
            {renderAsTag ? (
              <BareButton
                data-tag={chip}
                aria-label={t`Open documents tagged #${chip}`}
                dir="auto"
                onClick={() => dispatchTagClickEvent(chip)}
              >
                #{chip}
              </BareButton>
            ) : (
              <PropertyInlineLinks text={chip} />
            )}
            {readOnly ? null : (
              <BareButton
                data-testid="list-chip-remove"
                aria-label={t`Remove ${chip}`}
                onClick={() => removeChip(i)}
                className={cn(
                  'inline-flex items-center justify-center p-0.5',
                  renderAsTag &&
                    'text-primary-on-tint opacity-70 hover:text-primary-on-tint hover:opacity-100',
                  renderAsInvalidTag &&
                    'text-destructive opacity-70 hover:text-destructive hover:opacity-100',
                  !renderAsTag &&
                    !renderAsInvalidTag &&
                    'text-muted-foreground hover:text-foreground',
                )}
              >
                <X className="size-3" aria-hidden="true" />
              </BareButton>
            )}
          </span>
        );
        if (!renderAsInvalidTag) return chipBody;
        return (
          <Tooltip
            // biome-ignore lint/suspicious/noArrayIndexKey: chips are positional; user reorders via add/remove
            key={`${i}-${chip}`}
          >
            <TooltipTrigger render={chipBody} />
            <TooltipContent>{FRONTMATTER_TAG_GRAMMAR_HINT}</TooltipContent>
          </Tooltip>
        );
      })}
      {readOnly ? null : (
        <Input
          data-testid="list-chip-input"
          data-ok-declines-undo={isDrafting || unsaved ? undefined : ''}
          data-tag-invalid={draftRejected ? 'true' : undefined}
          type="text"
          {...field}
          placeholder={value.length === 0 ? t`Empty` : ''}
          aria-label={t`${keyName} value`}
          aria-invalid={draftRejected || invalid ? 'true' : undefined}
          aria-describedby={
            [draftRejected ? `${keyName}-tag-grammar` : null, describedBy ?? null]
              .filter((id) => id !== null)
              .join(' ') || undefined
          }
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            } else if (e.key === 'Backspace' && field.value === '' && value.length > 0) {
              e.preventDefault();
              removeChip(value.length - 1);
              save();
            } else field.onKeyDown(e);
          }}
          className={cn(
            PLAIN_FIELD_CLASS,
            'h-auto w-auto min-w-16 flex-1 px-0 py-0 focus-visible:bg-transparent aria-invalid:px-1 dark:focus-visible:bg-transparent',
            draftRejected && 'text-destructive placeholder:text-destructive/60',
          )}
        />
      )}
      {draftRejected && (
        <span
          id={`${keyName}-tag-grammar`}
          role="alert"
          data-testid="list-chip-input-error"
          className="w-full px-2 pt-0.5 text-xs text-destructive"
        >
          {FRONTMATTER_TAG_GRAMMAR_HINT}
        </span>
      )}
    </div>
  );
}

export const TYPE_ICON: Record<FrontmatterType, typeof Type> = {
  text: Type,
  number: Hash,
  boolean: SquareCheck,
  date: CalendarIcon,
  list: List,
  object: Braces,
};

const TYPE_LABEL: Record<FrontmatterType, MessageDescriptor> = {
  text: msg`Text`,
  number: msg`Number`,
  boolean: msg`Checkbox`,
  date: msg`Date`,
  list: msg`List`,
  object: msg`Object`,
};

const DEFAULT_VALUE_FOR_TYPE: Record<FrontmatterType, FrontmatterValue> = {
  text: '',
  number: 0,
  boolean: false,
  date: '',
  list: [],
  object: {},
};

export function defaultValueForType(type: FrontmatterType): FrontmatterValue {
  return type === 'date' ? localIsoDate() : DEFAULT_VALUE_FOR_TYPE[type];
}

interface TypeIconButtonProps {
  keyName: string;
  type: FrontmatterType;
  onChangeType: (next: FrontmatterType, begunAt?: FrontmatterPlace) => void;
  disabled?: boolean;
  finalFocus?: ComponentProps<typeof DropdownMenuContent>['finalFocus'];
}

export function TypeIconButton({
  keyName,
  type,
  onChangeType,
  disabled = false,
  finalFocus,
}: TypeIconButtonProps) {
  const { t } = useLingui();
  const Icon = TYPE_ICON[type];
  const typeLabel = t(TYPE_LABEL[type]);
  const { begunAt, begin } = useEditStart();
  if (disabled) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              disabled
              focusableWhenDisabled
              data-testid="type-icon-button"
              data-key={keyName}
              data-type={type}
              aria-label={t`${keyName} type: ${typeLabel} (inherited from folder properties; not editable here)`}
              className="cursor-default pointer-coarse:[--btn-size:--spacing(7)]"
            />
          }
        >
          <Icon className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent>
          <Trans>Inherited — set a value here to replace it.</Trans>
        </TooltipContent>
      </Tooltip>
    );
  }
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) begin();
      }}
    >
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="type-icon-button"
            data-key={keyName}
            data-type={type}
            aria-label={t`${keyName} type: ${typeLabel}. Click to change.`}
            className="pointer-coarse:[--btn-size:--spacing(7)]"
          />
        }
      >
        <Icon className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-(--anchor-width)"
        data-testid="type-picker-menu"
        finalFocus={finalFocus}
      >
        <DropdownMenuRadioGroup
          value={type}
          onValueChange={(next) => onChangeType(next as FrontmatterType, begunAt.current)}
        >
          {(Object.keys(TYPE_ICON) as FrontmatterType[])
            .filter((typeKey) => typeKey !== 'object')
            .map((typeKey) => {
              const ItemIcon = TYPE_ICON[typeKey];
              return (
                <DropdownMenuRadioItem
                  key={typeKey}
                  value={typeKey}
                  closeOnClick
                  data-testid="type-picker-item"
                  data-type={typeKey}
                >
                  <ItemIcon className="size-3.5 text-muted-foreground" />
                  <span>{t(TYPE_LABEL[typeKey])}</span>
                </DropdownMenuRadioItem>
              );
            })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function onlyText(value: FrontmatterValue): string | undefined {
  if (typeof value !== 'object') return String(value).trim();
  if (!Array.isArray(value) || value.length > 1) return undefined;
  return onlyText(value[0] ?? '');
}

export function coerceValue(
  value: FrontmatterValue,
  target: FrontmatterType,
  language: SupportedLocale,
): FrontmatterValue | undefined {
  switch (target) {
    case 'text': {
      if (Array.isArray(value)) return value.join(', ');
      if (typeof value === 'object' && value !== null) return '';
      return String(value);
    }
    case 'number': {
      if (typeof value === 'number') return value;
      const text = onlyText(value);
      if (text === undefined) return undefined;
      return text === '' ? 0 : (parseNumberInput(text) ?? undefined);
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const text = onlyText(value);
      if (text === undefined) return undefined;
      if (/^(?:|0|false|no|off)$/i.test(text)) return false;
      return /^(?:1|true|yes|on)$/i.test(text) || undefined;
    }
    case 'date': {
      const text = onlyText(value);
      if (text === undefined) return undefined;
      if (text === '') return localIsoDate();
      const read = parseFromInput(text, language);
      return read && format(read, 'yyyy-MM-dd');
    }
    case 'list': {
      if (Array.isArray(value)) return value;
      if (typeof value === 'object' && value !== null) return [];
      const s = String(value);
      return s ? [s] : [];
    }
    case 'object': {
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
      return {};
    }
  }
}

export function isComplexValue(value: FrontmatterValue): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === 'object' && entry !== null);
  }
  return typeof value === 'object' && value !== null;
}

export function isPlainObjectValue(
  value: FrontmatterValue,
): value is { [key: string]: FrontmatterValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isArrayOfObjectsValue(
  value: FrontmatterValue,
): value is Array<{ [key: string]: FrontmatterValue }> {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((entry) => isPlainObjectValue(entry as FrontmatterValue));
}

interface ComplexValueWidgetProps {
  keyName: string;
  value: FrontmatterValue;
}

export function ComplexValueWidget({ keyName, value }: ComplexValueWidgetProps) {
  const summary = summarizeComplexValue(value);
  const isArray = Array.isArray(value);
  return (
    <div
      data-testid="complex-value-widget"
      data-key={keyName}
      data-shape={isArray ? 'array' : 'object'}
      className="flex min-h-7 w-full min-w-0 items-center px-2 py-1"
    >
      <span className="truncate font-mono text-xs text-muted-foreground" title={summary}>
        {summary}
      </span>
      <span className="ml-2 shrink-0 text-2xs text-muted-foreground">
        <Trans>(read-only — edit in source mode for now)</Trans>
      </span>
    </div>
  );
}

const COMPLEX_PREVIEW_KEY_LIMIT = 4;

function summarizeComplexValue(value: FrontmatterValue): string {
  if (Array.isArray(value)) {
    return value.length === 1 ? '[1 item]' : `[${value.length} items]`;
  }
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    const head = keys.slice(0, COMPLEX_PREVIEW_KEY_LIMIT).join(', ');
    const more = keys.length > COMPLEX_PREVIEW_KEY_LIMIT ? `, …` : '';
    return `{${head}${more}}`;
  }
  return String(value);
}
