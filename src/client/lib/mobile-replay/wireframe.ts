import { Option, Schema } from "effect";

const Count = Schema.optional(Schema.Finite);
const Length = Schema.optional(Schema.Union([Schema.Finite, Schema.String]));
const Text = Schema.optional(Schema.String);
const Flag = Schema.optional(Schema.Boolean);
const Unknowns = Schema.optional(Schema.Array(Schema.Unknown));

const Style = Schema.Struct({
  color: Text,
  backgroundColor: Text,
  backgroundImage: Text,
  borderWidth: Length,
  borderRadius: Length,
  borderColor: Text,
  fontSize: Length,
  fontFamily: Text,
  horizontalAlign: Text,
  verticalAlign: Text,
  paddingTop: Length,
  paddingBottom: Length,
  paddingLeft: Length,
  paddingRight: Length,
  bar: Text,
});
export type Style = typeof Style.Type;

const Wireframe = Schema.Struct({
  id: Schema.Finite,
  x: Count,
  y: Count,
  width: Length,
  height: Length,
  type: Text,
  inputType: Text,
  text: Text,
  label: Text,
  url: Text,
  value: Schema.optional(Schema.Union([Schema.String, Schema.Finite])),
  max: Count,
  base64: Text,
  checked: Flag,
  disabled: Flag,
  options: Schema.optional(Schema.Array(Schema.String)),
  style: Schema.optional(Style),
  childWireframes: Unknowns,
});
export type Wireframe = typeof Wireframe.Type;

const isWireframe = Schema.is(Wireframe);

export const wireframesIn = (
  values: readonly unknown[] = [],
): readonly Wireframe[] => values.filter((value) => isWireframe(value));

const Parent = Schema.optional(Schema.NullOr(Schema.Finite));

const Change = Schema.Struct({ parentId: Parent, wireframe: Wireframe });
const Removal = Schema.Struct({ parentId: Parent, id: Schema.Finite });
export type Change = typeof Change.Type;

const isChange = Schema.is(Change);
const isRemoval = Schema.is(Removal);

const RawChanges = Schema.Struct({
  source: Schema.Literal(0),
  attributes: Schema.optional(Schema.Never),
  adds: Unknowns,
  updates: Unknowns,
  removes: Unknowns,
});

export const decodeScreen = Schema.decodeUnknownOption(
  Schema.Struct({ wireframes: Schema.Array(Schema.Unknown) }),
);

export interface Changes {
  readonly adds: readonly Change[];
  readonly updates: readonly Change[];
  readonly removes: readonly (typeof Removal.Type)[];
}

export const decodeChanges = (data: unknown): Option.Option<Changes> =>
  Option.map(
    Schema.decodeUnknownOption(RawChanges)(data),
    ({ adds = [], updates = [], removes = [] }) => ({
      adds: adds.filter((value) => isChange(value)),
      updates: updates.filter((value) => isChange(value)),
      removes: removes.filter((value) => isRemoval(value)),
    }),
  );

const Keyboard = Schema.Struct({
  open: Schema.Boolean,
  height: Length,
  width: Length,
  x: Count,
  y: Count,
});
export type Keyboard = typeof Keyboard.Type;

export const decodeKeyboard = Schema.decodeUnknownOption(
  Schema.Struct({ tag: Schema.Literal("keyboard"), payload: Keyboard }),
);

export const decodeTouch = Schema.decodeUnknownOption(
  Schema.StructWithRest(Schema.Struct({ id: Schema.Literal(0) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);
