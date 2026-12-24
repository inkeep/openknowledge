const OVERFLOWING_WRITER =
  /(?<![\w.-])([\w.-]+): (?:output size limit exceeded|total output size exceeded)/;

export function overflowingWriter(stderr: string): string | undefined {
  return OVERFLOWING_WRITER.exec(stderr)?.[1];
}
