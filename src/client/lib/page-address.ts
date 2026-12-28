interface Address {
  readonly host: string;
  readonly path: string;
}

const addressOf = (url: string): Address | undefined => {
  try {
    const { host, pathname, hash } = new URL(url);
    return host === ""
      ? undefined
      : { host, path: hash.startsWith("#/") ? hash : pathname };
  } catch {
    return undefined;
  }
};

export const shortAddresses = (
  urls: readonly (string | null)[],
): ((url: string) => string) => {
  const hosts = new Set(
    urls.flatMap((url) => {
      const address = url === null ? undefined : addressOf(url);
      return address === undefined ? [] : [address.host];
    }),
  );
  return (url) => {
    const address = addressOf(url);
    if (address === undefined) {
      return url;
    }
    return hosts.size > 1 || address.path === ""
      ? `${address.host}${address.path}`
      : address.path;
  };
};
