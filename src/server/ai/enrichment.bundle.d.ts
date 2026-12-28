export interface AiEvent {
  readonly event: string;
  properties: Record<string, unknown>;
}

export const processEvent: (
  event: AiEvent,
  searches?: Map<string, unknown>,
) => AiEvent;
