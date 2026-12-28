const encoder = new TextEncoder();

export const utf8Length = (text: string): number =>
  encoder.encode(text).byteLength;

export const jsonBytes = (value: unknown): number =>
  utf8Length(JSON.stringify(value));
