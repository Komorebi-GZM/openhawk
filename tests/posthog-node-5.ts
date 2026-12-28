import { captureAiGeneration } from "@posthog/ai";

type Client = Parameters<typeof captureAiGeneration>[0];

const isClient = (client: object): client is Client => "captureAi" in client;

export const captureWithNode5 = async (
  client: object,
  generation: Parameters<typeof captureAiGeneration>[1],
): Promise<void> => {
  if (!isClient(client)) {
    throw new TypeError("This posthog-node has no captureAi().");
  }
  await captureAiGeneration(client, generation);
};
