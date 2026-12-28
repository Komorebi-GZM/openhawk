const TOKENS =
  /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|\{\s*filters\s*\}/gu;

export const usesFilters = (query: string): boolean =>
  (query.match(TOKENS) ?? []).some((token) => token.startsWith("{"));

export const fillFilters = (query: string, condition: string): string =>
  query.replaceAll(TOKENS, (token) =>
    token.startsWith("{") ? condition : token,
  );
