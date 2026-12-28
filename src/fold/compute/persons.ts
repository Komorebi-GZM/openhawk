import { Equal } from "effect";

import { distinctIdKey } from "../../persons/person-key.ts";
import type { FoldEvent } from "../page.ts";
import type { PropertyEdit } from "./properties.ts";
import {
  applyOps,
  mergeOver,
  mergeUnder,
  MOST_PERSON_BYTES,
  withKey,
} from "./properties.ts";
import type { Person, ProjectSnapshot } from "./snapshot.ts";
import { earlier, fencedAt, later } from "./snapshot.ts";

interface NewLink {
  readonly distinctId: string;
  readonly personId: string;
  readonly noted: boolean;
}

interface PersonMove {
  readonly from: string;
  readonly to: string;
}

export interface PersonWrites {
  readonly created: readonly Person[];
  readonly updated: readonly Person[];
  readonly links: readonly NewLink[];
  readonly moves: readonly PersonMove[];
  readonly skippedMerges: number;
}

export const MOST_MOVED_IDS = 10_000;

const EPOCH = "1970-01-01T00:00:00.000Z";
const CREATOR = "$creator_event_uuid";

const PERSON_EVENTS = new Set([
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$set",
]);

const hourOf = (time: string) => `${time.slice(0, 13)}:00:00.000Z`;

const keyOf = (person: Person) =>
  person.rootGeneration === 0
    ? distinctIdKey(person.rootDistinctId)
    : person.id;

const segmentsOf = (
  events: readonly FoldEvent[],
  snapshot: ProjectSnapshot,
): FoldEvent[][] => {
  const segments: FoldEvent[][] = [[]];
  for (const event of events) {
    const fenced = [event.distinct_id, event.merge_source].some(
      (id) =>
        id !== undefined &&
        fencedAt(
          event.received_at,
          snapshot.aliases.get(id)?.fence?.profilesThrough,
        ),
    );
    if (fenced) {
      continue;
    }
    if (event.merge_source !== undefined) {
      segments.push([]);
    }
    if (event.makes_person === true) {
      segments.at(-1)?.push(event);
    }
  }
  return segments.filter((members) => members.length > 0);
};

const editOf = ({ event, ops }: FoldEvent): PropertyEdit | null =>
  ops === null || ops === undefined
    ? null
    : { ...ops, skipMinor: !PERSON_EVENTS.has(event) };

const edited = (
  person: Person,
  events: readonly FoldEvent[],
  fresh: boolean,
): Person => {
  const [first] = events;
  const base = fresh
    ? withKey(
        applyOps(person.properties, [first?.ops], MOST_PERSON_BYTES),
        CREATOR,
        person.properties[CREATOR],
        person.properties,
      )
    : person.properties;
  const edits = fresh ? events.slice(1) : events;
  const chosen = applyOps(
    base,
    edits.map((event) => editOf(event)),
    MOST_PERSON_BYTES,
  );
  let { lastSeenAt } = person;
  for (const event of events) {
    lastSeenAt = later(lastSeenAt, hourOf(event.ts));
  }
  return Equal.equals(person.properties, chosen) &&
    lastSeenAt === person.lastSeenAt
    ? person
    : { ...person, properties: chosen, lastSeenAt };
};

class People {
  readonly #snapshot: ProjectSnapshot;
  readonly #links = new Map<string, string>();
  readonly #persons: Map<string, Person>;
  readonly #added = new Map<string, NewLink>();
  readonly #moves: PersonMove[] = [];
  readonly #idCounts: Map<string, number>;
  #skippedMerges = 0;

  public constructor(snapshot: ProjectSnapshot) {
    this.#snapshot = snapshot;
    this.#persons = new Map(snapshot.persons);
    this.#idCounts = new Map(snapshot.idCounts);
    for (const [distinctId, { personId }] of snapshot.aliases) {
      if (personId !== null) {
        this.#links.set(distinctId, personId);
      }
    }
  }

  public personOf(distinctId: string): Person | undefined {
    const id = this.#links.get(distinctId);
    return id === undefined ? undefined : this.#persons.get(id);
  }

  public save(person: Person) {
    this.#persons.set(person.id, person);
  }

  #idsOf(person: Person) {
    return this.#idCounts.get(person.id) ?? 0;
  }

  #link(distinctId: string, person: Person) {
    this.#links.set(distinctId, person.id);
    this.#idCounts.set(person.id, this.#idsOf(person) + 1);
    this.#added.set(distinctId, {
      distinctId,
      personId: person.id,
      noted:
        keyOf(person) !== distinctIdKey(distinctId) ||
        (this.#snapshot.aliases.get(distinctId)?.fence ?? null) !== null,
    });
  }

  public adopt(event: FoldEvent, source: string) {
    const held = this.personOf(source);
    if (
      held !== undefined &&
      (event.allow_identified === true || !held.isIdentified) &&
      !this.#links.has(event.distinct_id)
    ) {
      this.#link(event.distinct_id, held);
    }
  }

  public create(distinctId: string, event: FoldEvent): string | undefined {
    const id = this.#snapshot.mintedIds.get(distinctId);
    if (this.#links.has(distinctId) || id === undefined) {
      return undefined;
    }
    const person: Person = {
      id,
      properties: { [CREATOR]: event.uuid },
      createdAt: event.ts,
      isIdentified: false,
      lastSeenAt: null,
      rootDistinctId: distinctId,
      rootGeneration:
        this.#snapshot.aliases.get(distinctId)?.fence?.profileGeneration ?? 0,
    };
    this.save(person);
    this.#link(distinctId, person);
    return id;
  }

  public merge(event: FoldEvent, sourceId: string, fresh: ReadonlySet<string>) {
    const target = this.personOf(event.distinct_id);
    const source = this.personOf(sourceId);
    if (target === undefined || source === undefined) {
      return;
    }
    if (
      source.id === target.id ||
      (event.allow_identified !== true && source.isIdentified)
    ) {
      this.save({ ...target, isIdentified: true });
      return;
    }
    if (this.#idsOf(source) > MOST_MOVED_IDS) {
      this.#skippedMerges += 1;
      this.save({ ...target, isIdentified: true });
      return;
    }
    this.#idCounts.set(target.id, this.#idsOf(target) + this.#idsOf(source));
    this.save({
      ...target,
      properties: mergeUnder(
        target.properties,
        mergeOver({}, source.properties),
      ),
      createdAt:
        source.createdAt > EPOCH && !fresh.has(source.id)
          ? earlier(target.createdAt, source.createdAt)
          : target.createdAt,
      lastSeenAt: later(target.lastSeenAt, source.lastSeenAt),
      isIdentified: true,
    });
    this.#persons.delete(source.id);
    this.#moves.push({ from: source.id, to: target.id });
    for (const [distinctId, personId] of this.#links) {
      if (personId === source.id) {
        this.#links.set(distinctId, target.id);
      }
    }
    for (const [distinctId, link] of this.#added) {
      if (link.personId === source.id) {
        this.#added.set(distinctId, {
          distinctId,
          personId: target.id,
          noted: true,
        });
      }
    }
  }

  public writes(): PersonWrites {
    const stored = this.#snapshot.persons;
    const finalOf = new Map<string, string>();
    for (const { from, to } of this.#moves.toReversed()) {
      finalOf.set(from, finalOf.get(to) ?? to);
    }
    const persons = [...this.#persons.values()];
    return {
      created: persons.filter((person) => !stored.has(person.id)),
      updated: persons.filter((person) => {
        const before = stored.get(person.id);
        return before !== undefined && !Equal.equals(before, person);
      }),
      links: [...this.#added.values()],
      moves: [...finalOf]
        .filter(([from]) => stored.has(from))
        .map(([from, to]) => ({ from, to })),
      skippedMerges: this.#skippedMerges,
    };
  }
}

const foldSegment = (
  people: People,
  members: readonly FoldEvent[],
): string | null => {
  const merges = members.flatMap((event) =>
    event.merge_source === undefined
      ? []
      : [{ event, source: event.merge_source }],
  );
  for (const { event, source } of merges) {
    people.adopt(event, source);
  }
  const fresh = new Set<string>();
  for (const event of members) {
    for (const distinctId of [event.distinct_id, event.merge_source]) {
      const id =
        distinctId === undefined ? undefined : people.create(distinctId, event);
      if (id !== undefined) {
        fresh.add(id);
      }
    }
  }
  for (const { event, source } of merges) {
    people.merge(event, source, fresh);
  }
  const byPerson = Map.groupBy(
    members,
    (event) => people.personOf(event.distinct_id)?.id,
  );
  for (const [id, events] of byPerson) {
    const [first] = events;
    const person =
      first === undefined ? undefined : people.personOf(first.distinct_id);
    if (id === undefined || person === undefined) {
      return "Missing profile after identity resolution";
    }
    people.save(edited(person, events, fresh.has(id)));
  }
  return null;
};

export const foldPersons = (
  events: readonly FoldEvent[],
  snapshot: ProjectSnapshot,
): PersonWrites | string => {
  const people = new People(snapshot);
  for (const members of segmentsOf(events, snapshot)) {
    const failure = foldSegment(people, members);
    if (failure !== null) {
      return failure;
    }
  }
  return people.writes();
};
