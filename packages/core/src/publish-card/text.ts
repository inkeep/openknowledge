export function stripControlCharacters(text: string): string {
  return text.replace(/[\v\f]/g, ' ').replace(/(?![\t\n\r])\p{Cc}/gu, '');
}

export function collapseWhitespace(text: string): string {
  return stripControlCharacters(text).replace(/\s+/g, ' ').trim();
}

export function cardText(parts: readonly (string | null)[]): string {
  let text = '';
  let afterStrike = false;
  let struck = false;
  for (const part of parts) {
    if (part === null) {
      afterStrike = true;
      struck = true;
      continue;
    }
    if (afterStrike && /^\s*[.,;:!?\p{Pe}]/u.test(part)) text = text.trimEnd() + part.trimStart();
    else if (afterStrike && /\p{Ps}$/u.test(text)) text += part.trimStart();
    else text += part;
    if (part.trim()) afterStrike = false;
  }
  return struck && /^[\s\p{P}]*$/u.test(text) ? '' : text;
}

interface Lead {
  heading?: string;
  paragraph?: string;
}

export class CardLead {
  private readonly current: Lead = {};
  private readonly struck: Lead = {};
  private hasCurrentText = false;

  get complete(): boolean {
    return this.current.heading !== undefined && this.current.paragraph !== undefined;
  }

  add(block: keyof Lead | 'subheading', text: string, original: string): void {
    if (text) this.hasCurrentText = true;
    if (block === 'subheading') return;
    if (text) this.current[block] ??= text;
    else if (original) this.struck[block] ??= original;
  }

  select(title: string | undefined, description: string | undefined): Readonly<Lead> {
    return this.hasCurrentText || title || description ? this.current : this.struck;
  }
}
