const UNCLEAR =
  /[@,\p{Cf}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export const firstName = (name: string): string => {
  const plain = name.normalize("NFKC");
  return UNCLEAR.test(plain)
    ? ""
    : (plain.split(/[\s._]+/u).find((part) => part !== "") ?? "");
};
