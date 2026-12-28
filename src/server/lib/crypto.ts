import { Layer } from "effect";
import { Digest, Mac, SecureRandom } from "effect/crypto";

export const WebCryptoLayer = Layer.merge(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
