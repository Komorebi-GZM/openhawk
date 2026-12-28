import { isAiEvent } from "./person-ops.ts";

type Properties = Readonly<Record<string, unknown>>;

const withoutPersonUpdates = ({
  $set: _set,
  $set_once: _setOnce,
  ...stored
}: Properties): Properties => stored;

const withoutDefaultFlag = (properties: Properties): Properties => {
  const { $process_person_profile: processPerson, ...stored } = properties;
  return processPerson === false ? properties : stored;
};

const withoutUnstored = ({
  $heatmap_data: _heatmap,
  ph_product_tours: _tours,
  $product_tours_activated: _activated,
  $override_feature_flag_payloads: _payloads,
  ...stored
}: Properties): Properties => stored;

export const storedProperties = (
  event: string,
  sent: Properties,
): Properties => {
  const properties = withoutUnstored(sent);
  if (event === "$exception") {
    return withoutPersonUpdates(properties);
  }
  const stored = withoutDefaultFlag(properties);
  return isAiEvent(event) ? withoutPersonUpdates(stored) : stored;
};
