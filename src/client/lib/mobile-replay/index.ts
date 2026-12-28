// Adapted from https://github.com/PostHog/posthog-foss/tree/e7c708656764ec5d10184904fcf3ee5e1dc626dd/common/replay-shared/src/mobile
import { Option } from "effect";

import type { DrawnNode, ElementNode } from "./draw.ts";
import { drawAll, element, FIRST_ID_ABOVE_SDK_IDS, text } from "./draw.ts";
import { siblingOrder } from "./sibling-order.ts";
import { css, imageUrl, keyboardPlace, look, PAGE_CSS } from "./styles.ts";
import type { Change, Changes, Keyboard, Wireframe } from "./wireframe.ts";
import {
  decodeChanges,
  decodeKeyboard,
  decodeScreen,
  decodeTouch,
  wireframesIn,
} from "./wireframe.ts";

const FULL_SNAPSHOT = 2;
const INCREMENTAL_SNAPSHOT = 3;
const META = 4;
const CUSTOM = 5;
const DOCUMENT = 0;
const DOCUMENT_TYPE = 1;
const MUTATION = 0;

const BODY_ID = FIRST_ID_ABOVE_SDK_IDS;
const KEYBOARD_ID = FIRST_ID_ABOVE_SDK_IDS + 1;

interface Drawing {
  readonly type: number;
  readonly data?: unknown;
}

interface ReplayEvent extends Drawing {
  readonly timestamp: number;
}

const page = (childNodes: readonly DrawnNode[]): Drawing => ({
  type: FULL_SNAPSHOT,
  data: {
    node: {
      type: DOCUMENT,
      id: FIRST_ID_ABOVE_SDK_IDS + 2,
      childNodes: [
        {
          type: DOCUMENT_TYPE,
          id: FIRST_ID_ABOVE_SDK_IDS + 3,
          name: "html",
          publicId: "",
          systemId: "",
        },
        element("html", {}, [
          element("head", {}, [element("style", {}, [text(PAGE_CSS)])]),
          element("body", {}, childNodes, BODY_ID),
        ]),
      ],
    },
    initialOffset: { top: 0, left: 0 },
  },
});

interface Added {
  readonly parentId: number;
  readonly nextId: number | null;
  readonly node: DrawnNode;
}

const added = (
  parentId: number,
  node: DrawnNode,
  nextId: number | null = null,
): readonly Added[] =>
  "childNodes" in node
    ? [
        { parentId, nextId, node: { ...node, childNodes: [] } },
        ...node.childNodes.flatMap((child) => added(node.id, child)),
      ]
    : [{ parentId, nextId, node }];

interface Mutation {
  readonly adds?: readonly Added[];
  readonly removes?: readonly {
    readonly parentId: number;
    readonly id: number;
  }[];
  readonly attributes?: readonly {
    readonly id: number;
    readonly attributes: Readonly<Record<string, string>>;
  }[];
}

const mutation = ({
  adds = [],
  removes = [],
  attributes = [],
}: Mutation): Drawing => ({
  type: INCREMENTAL_SNAPSHOT,
  data: { source: MUTATION, texts: [], adds, removes, attributes },
});

const idsBelow = (
  values: readonly unknown[] | undefined,
): readonly number[] => {
  const inside = wireframesIn(values);
  return [
    ...inside.map(({ id }) => id),
    ...inside.flatMap(({ childWireframes }) => idsBelow(childWireframes)),
  ];
};

const outermost = (changes: readonly Change[]): readonly Change[] => {
  const inside = new Set(
    changes.flatMap(({ wireframe }) => idsBelow(wireframe.childWireframes)),
  );
  const latest = new Map(
    changes.map((change) => [change.wireframe.id, change]),
  );
  return [...latest.values()].filter(
    ({ wireframe }) => !inside.has(wireframe.id),
  );
};

const parentOf = ({
  parentId,
}: {
  readonly parentId?: number | null | undefined;
}): number => parentId ?? BODY_ID;

const parentOfChange = (change: Change): number =>
  change.wireframe.type === "screenshot" ? BODY_ID : parentOf(change);

const screenshotOnly = (wireframes: readonly unknown[]): Wireframe | null => {
  const [only, ...others] = wireframesIn(wireframes);
  return others.length === 0 && only?.type === "screenshot" ? only : null;
};

const looksSame = (left: Wireframe, right: Wireframe): boolean =>
  left.id === right.id && css(look(left)) === css(look(right));

const sizeOf = ({ width, height }: Wireframe): readonly Drawing[] =>
  typeof width === "number" && typeof height === "number"
    ? [{ type: META, data: { href: "", width, height } }]
    : [];

const SWAPS_PER_FULL_SNAPSHOT = 30;

const drawing = () => {
  const order = siblingOrder();
  let keyboard: ElementNode | null = null;
  let shown: Wireframe | null = null;
  let swaps = 0;
  let sized = false;

  const screen = (wireframes: readonly unknown[]): readonly Drawing[] => {
    const views = wireframesIn(wireframes);
    const next = screenshotOnly(wireframes);
    const isSwap =
      next?.base64 !== undefined &&
      shown?.base64 !== undefined &&
      looksSame(shown, next) &&
      swaps < SWAPS_PER_FULL_SNAPSHOT;
    shown = next;
    swaps = isSwap ? swaps + 1 : 0;
    if (isSwap) {
      const src = imageUrl(next.base64);
      return [mutation({ attributes: [{ id: next.id, attributes: { src } }] })];
    }
    order.reset(BODY_ID, views);
    const size = sized ? [] : views.slice(0, 1).flatMap((view) => sizeOf(view));
    sized = true;
    return [
      ...size,
      page([...drawAll(wireframes), ...(keyboard === null ? [] : [keyboard])]),
    ];
  };

  const change = ({ adds, updates, removes }: Changes): readonly Drawing[] => {
    const changed = outermost([...adds, ...updates]);
    const views = changed.map(({ wireframe }) => wireframe);
    const isOnBody = changed.every((next) => parentOfChange(next) === BODY_ID);
    if (isOnBody && screenshotOnly(views) !== null) {
      return screen(views);
    }
    shown = null;
    const replaced = outermost(updates);
    for (const { id } of removes) {
      order.remove(id);
    }
    return [
      mutation({
        adds: order
          .place(
            changed.map((next) => ({
              parentId: parentOfChange(next),
              wireframe: next.wireframe,
            })),
          )
          .flatMap(({ parentId, nextId, wireframe }) =>
            drawAll([wireframe]).flatMap((node) =>
              added(parentId, node, nextId),
            ),
          ),
        removes: [
          ...removes.map((gone) => ({ parentId: parentOf(gone), id: gone.id })),
          ...replaced.map((next) => ({
            parentId: parentOfChange(next),
            id: next.wireframe.id,
          })),
        ],
      }),
    ];
  };

  const type = (payload: Keyboard): readonly Drawing[] => {
    const removes =
      keyboard === null ? [] : [{ parentId: BODY_ID, id: KEYBOARD_ID }];
    keyboard = payload.open
      ? element(
          "div",
          { style: css(keyboardPlace(payload)) },
          [text("Keyboard")],
          KEYBOARD_ID,
        )
      : null;
    return [
      mutation({
        adds: keyboard === null ? [] : added(BODY_ID, keyboard),
        removes,
      }),
    ];
  };

  const startPage = () => {
    shown = null;
    sized = true;
  };

  return { screen, change, type, startPage };
};

const isMobile = ({ data }: ReplayEvent): boolean =>
  Option.isSome(decodeScreen(data)) ||
  Option.exists(
    decodeChanges(data),
    ({ adds, updates }) => adds.length + updates.length > 0,
  );

export const drawMobile = <Event extends ReplayEvent>(
  events: readonly Event[],
): readonly (Event | ReplayEvent)[] => {
  if (!events.some((event) => isMobile(event))) {
    return events;
  }
  const draw = drawing();
  const drawn = ({
    type,
    data,
  }: ReplayEvent): Option.Option<readonly Drawing[]> => {
    if (type === FULL_SNAPSHOT) {
      return Option.map(decodeScreen(data), ({ wireframes }) =>
        draw.screen(wireframes),
      );
    }
    if (type === INCREMENTAL_SNAPSHOT) {
      return decodeChanges(data).pipe(
        Option.map((changes) => draw.change(changes)),
        Option.orElse(() =>
          Option.map(decodeTouch(data), (touch) => [
            { type, data: { ...touch, id: BODY_ID } },
          ]),
        ),
      );
    }
    if (type === META) {
      draw.startPage();
    }
    return type === CUSTOM
      ? Option.map(decodeKeyboard(data), ({ payload }) => draw.type(payload))
      : Option.none();
  };
  return events.flatMap<Event | ReplayEvent>((event) =>
    Option.match(drawn(event), {
      onNone: () => [event],
      onSome: (drawings) =>
        drawings.map(({ type, data }) => ({
          type,
          data,
          timestamp: event.timestamp,
        })),
    }),
  );
};
