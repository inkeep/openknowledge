export function doubleQuotedYamlScalar(value: string): string {
  return JSON.stringify(value);
}

function hex(code: number, width: number): string {
  return code.toString(16).toUpperCase().padStart(width, '0');
}

export function asciiYamlSpellings(value: string): string[] {
  return [
    value.replace(/[^\x20-\x7e]/g, (unit) => `\\u${hex(unit.charCodeAt(0), 4).toLowerCase()}`),
    value.replace(/[^\x20-\x7e]/gu, (char) => {
      const code = char.codePointAt(0) ?? 0;
      if (code <= 0xff) return `\\x${hex(code, 2)}`;
      return code <= 0xffff ? `\\u${hex(code, 4)}` : `\\U${hex(code, 8)}`;
    }),
  ];
}

export function singleQuotedYamlScalar(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
