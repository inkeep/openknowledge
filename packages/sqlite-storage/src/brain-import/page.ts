export function importPage<Row extends object>(
  sql: string,
  keys: readonly (keyof Row & string)[],
  params: readonly unknown[],
  limit: number,
  after: Row | undefined,
): [string, readonly unknown[]] {
  const order = keys.join(', ');
  const cursor = after === undefined ? [] : keys.map((key) => after[key]);
  const where = cursor.length ? ` WHERE (${order}) > (${keys.map(() => '?').join(', ')})` : '';
  return [
    `SELECT * FROM (${sql})${where} ORDER BY ${order} LIMIT ?`,
    [...params, ...cursor, limit],
  ];
}
