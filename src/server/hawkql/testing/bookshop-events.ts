export interface CaptureEvent {
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

const DAY_MS = 86_400_000;

type At = readonly [daysBack: number, hour: number, minute?: number];

export const memberId = (index: number) =>
  `reader-${String(index).padStart(5, "0")}`;
export const browserId = (index: number) =>
  `browser-${String(index).padStart(6, "0")}`;

const WEB = { $lib: "web", $is_identified: true };

export const bookshopEvents = (day0Ms: number): CaptureEvent[] => {
  const events: CaptureEvent[] = [];
  const add = (
    event: string,
    distinctId: string,
    [daysBack, hour, minute = 0]: At,
    properties: Readonly<Record<string, unknown>> = {},
  ) => {
    const at = day0Ms - daysBack * DAY_MS + (hour * 60 + minute) * 60_000;
    events.push({
      event,
      distinct_id: distinctId,
      timestamp: new Date(at).toISOString(),
      properties,
    });
  };

  const buy = (
    who: number,
    at: At,
    order: Readonly<Record<string, unknown>>,
    shop?: string,
  ) => {
    add("book bought", memberId(who), at, {
      ...order,
      ...(shop === undefined ? {} : { $groups: { organization: shop } }),
    });
  };
  const crime = { genre: "crime", author: "Ada Reed", format: "paper" };
  const travel = { genre: "travel", author: "Ben Moss", format: "audio" };
  const poetry = { genre: "poetry", author: "Cleo Hart", format: "ebook" };
  buy(1, [1, 14], { ...crime, copies: 2, price: 18.5 }, "harbour");
  buy(2, [1, 15, 20], { ...travel, copies: 5, price: 40.25 }, "station");
  buy(3, [2, 3, 30], { ...poetry, copies: "1", price: "7.05" }, "harbour");
  buy(1, [3, 2, 30], { ...crime, copies: 1, price: 9.1 }, "harbour");
  buy(1, [3, 2, 40], { ...travel, copies: 1, price: 8 }, "station");
  buy(4, [5, 9], { copies: 3, price: 0.3, author: "Dov Lind" });
  buy(4, [5, 9, 5], { genre: "crime", copies: "n/a", format: "gift card" });
  buy(2, [6, 11], { ...crime, copies: 4, price: 30 }, "station");
  buy(5, [20, 10], { ...travel, copies: 2, price: 21.75 }, "market");
  buy(5, [20, 10, 5], { ...travel, copies: 2, price: 21.75 }, "market");
  buy(2, [35, 9], { ...poetry, copies: 7, price: 63 }, "harbour");
  buy(1, [120, 9], { ...crime, copies: 25, price: 200 }, "harbour");

  add("sample read", memberId(1), [6, 10]);
  add("sample read", memberId(2), [7, 13]);
  add("sample read", memberId(6), [2, 9]);
  add("sample read", memberId(7), [22, 9]);
  add("book reviewed", memberId(1), [1, 18]);
  add("book reviewed", memberId(2), [1, 19]);
  add("book reviewed", memberId(8), [4, 12]);
  add("book returned", memberId(2), [1, 20]);
  add("book returned", memberId(5), [12, 9]);

  add("$pageview", memberId(1), [1, 12, 30], WEB);
  add("$pageview", memberId(1), [6, 13], WEB);
  add("$pageview", memberId(2), [1, 13], WEB);
  add("$pageview", memberId(5), [4, 9], WEB);
  add("$pageview", memberId(6), [3, 2, 30], WEB);
  add("staff page opened", memberId(8), [1, 12, 30], WEB);
  add("$pageview", memberId(7), [1, 16], { ...WEB, $lib: "posthog-node" });
  add("$pageview", memberId(4), [2, 14], { ...WEB, $is_identified: false });
  add("$pageview", browserId(1), [1, 14], { ...WEB, $is_identified: false });
  add("$pageview", browserId(2), [1, 15], WEB);
  add("$pageview", "reader-0000é", [1, 15], WEB);

  const save = (
    list: number,
    at: At,
    properties: Readonly<Record<string, unknown>>,
  ) => {
    add("wishlist saved", `wishlist-${list}`, at, properties);
  };
  save(1, [100, 10], {
    format: "audio",
    language: "en",
    books: 1,
    shared: false,
    tags: [],
    reminders: 100,
  });
  save(1, [2, 10], {
    format: "paper",
    language: "en",
    books: 9,
    shared: true,
    tags: ["gifts", "summer"],
    reminders: 4,
  });
  save(2, [5, 10], {
    format: "audio",
    language: "fr",
    books: 3,
    shared: true,
    tags: ["summer"],
    reminders: 0,
  });
  save(2, [1, 13], {
    format: "audio",
    language: "en",
    books: 4,
    shared: false,
    tags: [],
    reminders: 2,
  });
  save(3, [6, 10], {
    format: "Ebook",
    language: "pt",
    books: 6,
    shared: false,
    tags: ["gifts"],
  });
  save(3, [3, 2, 30], { format: "paper", language: "fr", shared: true });
  save(4, [60, 10], { format: "paper", language: "en", books: 5, tags: [] });
  save(4, [20, 10], {
    format: "paper",
    language: "en",
    books: 8,
    shared: true,
    tags: ["school"],
    reminders: 8,
  });
  save(5, [1, 14], {
    format: "Ebook",
    language: "en",
    books: 2,
    shared: false,
    tags: ["gifts"],
    reminders: 1,
  });
  save(5, [1, 14, 30], {
    format: "PAPER",
    language: "en",
    books: 2,
    shared: false,
    tags: ["gifts", "summer", 'a "quoted" tag'],
    reminders: "5",
  });
  save(6, [2, 3, 30], { format: "paper", language: "fr" });
  save(7, [4, 15], { format: "audio", language: "en", books: 1 });
  return events;
};
