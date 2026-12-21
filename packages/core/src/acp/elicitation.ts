export type ElicitationValue = string | number | boolean | string[];

export interface ElicitationOption {
  value: string;
  label: string;
  description?: string;
}

interface FieldBase {
  key: string;
  label: string;
  description?: string;
  required: boolean;
}

export type ElicitationField =
  | (FieldBase & { kind: 'choice'; options: ElicitationOption[]; default?: string })
  | (FieldBase & {
      kind: 'multi_choice';
      options: ElicitationOption[];
      minItems?: number;
      maxItems?: number;
      default?: string[];
    })
  | (FieldBase & {
      kind: 'text';
      minLength?: number;
      maxLength?: number;
      default?: string;
    })
  | (FieldBase & {
      kind: 'number';
      integer: boolean;
      minimum?: number;
      maximum?: number;
      default?: number;
    })
  | (FieldBase & { kind: 'boolean'; default?: boolean });

export type ElicitationContent = Record<string, ElicitationValue>;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function options(raw: unknown): ElicitationOption[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ElicitationOption[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      out.push({ value: entry, label: entry });
      continue;
    }
    if (!isRecord(entry) || typeof entry.const !== 'string') return null;
    const description = str(entry.description);
    out.push({
      value: entry.const,
      label: str(entry.title) ?? entry.const,
      ...(description !== undefined ? { description } : {}),
    });
  }
  return out;
}

function field(key: string, raw: unknown, required: boolean): ElicitationField | null {
  if (!isRecord(raw)) return null;
  const description = str(raw.description);
  const base: FieldBase = {
    key,
    label: str(raw.title) ?? key,
    ...(description !== undefined ? { description } : {}),
    required,
  };
  const optional = <T>(name: string, value: T | undefined) =>
    value === undefined ? {} : { [name]: value };
  switch (raw.type) {
    case 'string': {
      if (raw.oneOf != null || raw.enum != null) {
        const choices = options(raw.oneOf ?? raw.enum);
        if (choices === null) return null;
        const fallback = str(raw.default);
        return {
          ...base,
          kind: 'choice',
          options: choices,
          ...optional('default', choices.some((o) => o.value === fallback) ? fallback : undefined),
        };
      }
      return {
        ...base,
        kind: 'text',
        ...optional('minLength', num(raw.minLength)),
        ...optional('maxLength', num(raw.maxLength)),
        ...optional('default', typeof raw.default === 'string' ? raw.default : undefined),
      };
    }
    case 'number':
    case 'integer':
      return {
        ...base,
        kind: 'number',
        integer: raw.type === 'integer',
        ...optional('minimum', num(raw.minimum)),
        ...optional('maximum', num(raw.maximum)),
        ...optional('default', num(raw.default)),
      };
    case 'boolean':
      return {
        ...base,
        kind: 'boolean',
        ...optional('default', typeof raw.default === 'boolean' ? raw.default : undefined),
      };
    case 'array': {
      const items = isRecord(raw.items) ? raw.items : null;
      const choices = items === null ? null : options(items.anyOf ?? items.enum);
      if (choices === null) return null;
      const fallback = Array.isArray(raw.default)
        ? raw.default.filter((v): v is string => choices.some((o) => o.value === v))
        : undefined;
      return {
        ...base,
        kind: 'multi_choice',
        options: choices,
        ...optional('minItems', num(raw.minItems)),
        ...optional('maxItems', num(raw.maxItems)),
        ...optional('default', fallback),
      };
    }
    default:
      return null;
  }
}

export function normalizeElicitationSchema(schema: unknown): ElicitationField[] | null {
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((k) => typeof k === 'string') : [],
  );
  const properties = schema.properties;
  if ([...required].some((key) => !Object.hasOwn(properties, key))) return null;
  const fields: ElicitationField[] = [];
  for (const [key, raw] of Object.entries(properties)) {
    const parsed = field(key, raw, required.has(key));
    if (parsed === null) return null;
    fields.push(parsed);
  }
  return fields.length === 0 ? null : fields;
}

function fieldAccepts(f: ElicitationField, value: unknown): boolean {
  switch (f.kind) {
    case 'choice':
      return typeof value === 'string' && f.options.some((o) => o.value === value);
    case 'multi_choice':
      return (
        Array.isArray(value) &&
        value.every((v) => typeof v === 'string' && f.options.some((o) => o.value === v)) &&
        new Set(value).size === value.length &&
        (f.minItems === undefined || value.length >= f.minItems) &&
        (f.maxItems === undefined || value.length <= f.maxItems)
      );
    case 'text': {
      if (typeof value !== 'string') return false;
      const length = [...value].length;
      return (
        (f.minLength === undefined || length >= f.minLength) &&
        (f.maxLength === undefined || length <= f.maxLength)
      );
    }
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (!f.integer || Number.isInteger(value)) &&
        (f.minimum === undefined || value >= f.minimum) &&
        (f.maximum === undefined || value <= f.maximum)
      );
    case 'boolean':
      return typeof value === 'boolean';
  }
}

export function acceptedElicitationContent(
  fields: readonly ElicitationField[],
  content: unknown,
): ElicitationContent | null {
  if (!isRecord(content)) return null;
  const out: ElicitationContent = {};
  for (const f of fields) {
    const value = content[f.key];
    if (value === undefined) {
      if (f.required) return null;
      continue;
    }
    if (!fieldAccepts(f, value)) return null;
    out[f.key] = value as ElicitationValue;
  }
  return out;
}
