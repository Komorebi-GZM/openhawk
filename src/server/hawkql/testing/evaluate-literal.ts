const PART = /'(?<text>(?:[^']|'')*)'|chr\((?<code>\d+)\)/uy;

const partAt = (sql: string, at: number): [string, number] => {
  PART.lastIndex = at;
  const match = PART.exec(sql);
  if (match === null) {
    throw new Error(`not a literal part at ${at} in ${sql}`);
  }
  const { text, code } = match.groups ?? {};
  const value =
    text === undefined
      ? String.fromCodePoint(Number(code))
      : text.replaceAll("''", "'");
  return [value, PART.lastIndex];
};

export const evaluateLiteral = (sql: string): string => {
  if (!sql.startsWith("concat(")) {
    const [value, end] = partAt(sql, 0);
    if (end !== sql.length) {
      throw new Error(`trailing text in ${sql}`);
    }
    return value;
  }
  let at = "concat(".length;
  let result = "";
  for (;;) {
    const [value, end] = partAt(sql, at);
    result += value;
    if (sql.startsWith(", ", end)) {
      at = end + 2;
    } else if (end === sql.length - 1 && sql.endsWith(")")) {
      return result;
    } else {
      throw new Error(`unexpected text at ${end} in ${sql}`);
    }
  }
};
