interface Agent {
  readonly source: string;
  readonly id: string;
}

interface ListedValue {
  readonly value: string;
  readonly name: string;
  readonly description?: string | null;
}

interface OfferedSetting {
  readonly id: string;
  readonly category?: string | null;
  readonly options?: readonly (ListedValue | { readonly options: readonly ListedValue[] })[];
}

interface ClaudeModel {
  readonly family: string;
  readonly version: string;
  readonly contextSize?: string;
}

const MODEL_ID = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[(\d+m)\])?$/;
const MODEL_LABEL = /^(?:claude )?([a-z]+) (\d+)(?:\.(\d+))?(?: \((\d+m) context\))?$/;
const CONTEXT_SIZE = /\[(\d+m)\]$/;
const SEVERAL_MODELS = /^(?:best|opusplan)(?:\[\d+m\])?$/;

function isClaude({ source, id }: Agent): boolean {
  return source === 'registry' && id === 'claude-acp';
}

function normalized(id: string): string {
  return id.toLowerCase().replace(/-(\d+m)$/, '[$1]');
}

function modelIn(text: string, pattern: RegExp): ClaudeModel | undefined {
  const match = pattern.exec(normalized(text));
  if (match === null) return undefined;
  const [, family, major, minor, contextSize] = match;
  return { family, version: minor === undefined ? major : `${major}.${minor}`, contextSize };
}

function modelOfRow({ value, name, description }: ListedValue): ClaudeModel | undefined {
  const id = normalized(value);
  const own = modelIn(id, MODEL_ID);
  if (own !== undefined || SEVERAL_MODELS.test(id)) return own;
  const label = value === 'default' ? (description ?? '') : name.replace(` (${value})`, '');
  const model = modelIn(label, MODEL_ID) ?? modelIn(label, MODEL_LABEL);
  return model && { ...model, contextSize: CONTEXT_SIZE.exec(id)?.[1] ?? model.contextSize };
}

export function claudeModelName(agent: Agent, modelId: string): string | undefined {
  const model = isClaude(agent) ? modelIn(modelId, MODEL_ID) : undefined;
  if (model === undefined || model.contextSize !== undefined) return undefined;
  return `${model.family.charAt(0).toUpperCase()}${model.family.slice(1)} ${model.version}`;
}

export function withModelAsListed(
  agent: Agent,
  offered: readonly OfferedSetting[],
  values: Readonly<Record<string, string | boolean>>,
): Readonly<Record<string, string | boolean>> {
  if (!isClaude(agent)) return values;
  const setting = offered.find(({ category }) => category === 'model');
  const saved = setting && values[setting.id];
  if (setting?.options === undefined || typeof saved !== 'string') return values;
  const listed = setting.options.flatMap((entry) => ('value' in entry ? [entry] : entry.options));
  const wanted = modelIn(saved, MODEL_ID);
  if (wanted === undefined || listed.some(({ value }) => value === saved)) return values;
  const sameModel = listed.filter((row) => {
    const model = modelOfRow(row);
    return (
      model?.family === wanted.family &&
      model.version === wanted.version &&
      model.contextSize === wanted.contextSize
    );
  });
  const found =
    sameModel.find(({ value }) => modelIn(value, MODEL_ID)) ??
    sameModel.find(({ value }) => value !== 'default') ??
    sameModel[0];
  return found === undefined ? values : { ...values, [setting.id]: found.value };
}
