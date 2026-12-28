const QUOTED = /'(?:''|[^'])*'|"(?:""|[^"])*"/uy;

export const closing = (sql: string, open: number): number => {
  const pair: Readonly<Record<string, string>> = { "(": ")", "[": "]" };
  const stack: string[] = [];
  let index = open;
  while (index < sql.length) {
    QUOTED.lastIndex = index;
    const quoted = QUOTED.exec(sql);
    if (quoted) {
      index += quoted[0].length;
      continue;
    }
    const char = sql.charAt(index);
    const close = pair[char];
    if (close !== undefined) {
      stack.push(close);
    } else if (char === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) {
        return index + 1;
      }
    }
    index += 1;
  }
  throw new Error(`Unbalanced SQL at ${open}`);
};

export const opening = (sql: string, end: number): number => {
  const open: number[] = [];
  for (let index = 0; index < end; index += 1) {
    QUOTED.lastIndex = index;
    const quoted = QUOTED.exec(sql);
    if (quoted) {
      index += quoted[0].length - 1;
    } else if ("([".includes(sql.charAt(index))) {
      open.push(index);
    } else if (")]".includes(sql.charAt(index))) {
      const start = open.pop();
      if (index === end - 1 && start !== undefined) {
        return start;
      }
    }
  }
  throw new Error(`Unbalanced SQL before ${end}`);
};

export const operandStart = (sql: string, end: number): number => {
  if (sql.charAt(end - 1) === ")") {
    const start = opening(sql, end);
    const name = /[A-Za-z_]\w*$/u.exec(sql.slice(0, start));
    return name ? start - name[0].length : start;
  }
  const chain = /(?:"[^"]+"\.)*"[^"]+"$/u.exec(sql.slice(0, end));
  if (!chain) {
    throw new Error(`No operand before ${end}`);
  }
  return end - chain[0].length;
};
