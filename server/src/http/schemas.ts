import { type Static, type TSchema, Type } from "@sinclair/typebox";
export type { Static };

// Null first: with coerceTypes, ajv would otherwise turn null into 0 or "" for the first branch.
const Nullable = <T extends TSchema>(t: T) => Type.Union([Type.Null(), t]);

export const ErrorBody = Type.Object(
  { error: Type.Object({ code: Type.String(), message: Type.String() }) },
);

export const Calendar = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    color: Type.String({ description: "#rrggbb" }),
    visible: Type.Boolean(),
    sortOrder: Type.Integer(),
    builtin: Type.Boolean({ description: "True for the built-in Birthdays (entries come from /birthdays) and US Holidays (read-only) calendars" }),
  },
);

export const CalendarInput = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    color: Type.Optional(Type.String({ pattern: "^#[0-9a-fA-F]{6}$" })),
    visible: Type.Optional(Type.Boolean()),
    sortOrder: Type.Optional(Type.Integer()),
  },
  { additionalProperties: false },
);

export const EventOccurrence = Type.Object(
  {
    id: Type.String({ description: "Occurrence id: the event id, or eventId::originalStart for a repeating event" }),
    kind: Type.Literal("event"),
    eventId: Type.String(),
    calendarId: Type.String(),
    title: Type.String(),
    location: Type.String(),
    notes: Type.String(),
    allDay: Type.Boolean(),
    start: Type.String({ description: "UTC instant, or YYYY-MM-DD for all-day" }),
    end: Type.String({ description: "Exclusive. UTC instant, or the day after the last day for all-day" }),
    startLocal: Nullable(Type.String()),
    endLocal: Nullable(Type.String()),
    timezone: Type.String(),
    recurring: Type.Boolean(),
    rrule: Nullable(Type.String()),
    occurrence: Nullable(Type.String({ description: "Original start within the series; pass as ?occurrence= with scope this/following" })),
    modified: Type.Boolean(),
    reminders: Type.Array(Type.Integer()),
  },
);

export const BirthdayOccurrence = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal("birthday"),
    birthdayId: Type.String(),
    calendarId: Type.Literal("birthdays"),
    title: Type.String(),
    name: Type.String(),
    allDay: Type.Literal(true),
    start: Type.String(),
    end: Type.String(),
    age: Nullable(Type.Integer()),
  },
);

export const HolidayOccurrence = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal("holiday"),
    calendarId: Type.Literal("holidays"),
    title: Type.String(),
    holidayType: Type.Union([Type.Literal("federal"), Type.Literal("observance")], { description: "federal: a US federal holiday; observance: marked but not a day off" }),
    observed: Type.Boolean({ description: "The weekday a federal holiday that falls on a weekend is observed on" }),
    allDay: Type.Literal(true),
    start: Type.String(),
    end: Type.String(),
  },
);

export const EventDetail = Type.Object(
  {
    id: Type.String(),
    icalUid: Type.String(),
    calendarId: Type.String(),
    title: Type.String(),
    location: Type.String(),
    notes: Type.String(),
    allDay: Type.Boolean(),
    start: Type.String(),
    end: Type.String(),
    startLocal: Nullable(Type.String()),
    endLocal: Nullable(Type.String()),
    timezone: Type.String(),
    rrule: Nullable(Type.String()),
    reminders: Type.Array(Type.Integer()),
    createdAt: Type.String(),
    updatedAt: Type.String(),
    deletedAt: Nullable(Type.String()),
    lastChangedBy: Type.String(),
    exceptions: Type.Array(
      Type.Object({
        occurrence: Type.String(),
        cancelled: Type.Boolean(),
        title: Type.Optional(Type.String()),
        start: Type.Optional(Type.String()),
        end: Type.Optional(Type.String()),
      }),
    ),
  },
);

const eventFields = {
  calendarId: Type.String(),
  title: Type.String({ minLength: 1, maxLength: 500 }),
  location: Type.Optional(Type.String({ maxLength: 1000 })),
  notes: Type.Optional(Type.String({ maxLength: 20000 })),
  allDay: Type.Optional(Type.Boolean()),
  start: Type.String({ description: "2026-12-17T09:00 (in timezone), an ISO instant with offset, or 2026-12-17 for all-day" }),
  end: Type.Optional(Type.String({ description: "Exclusive. Defaults to 1 hour after start, or the next day for all-day" })),
  timezone: Type.Optional(Type.String({ description: "IANA name; defaults to the calendar's timezone setting" })),
  rrule: Type.Optional(Nullable(Type.String({ description: "RFC 5545 RRULE, e.g. FREQ=WEEKLY;BYDAY=MO,WE" }))),
  reminders: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 40320 }), { description: "Minutes before start" })),
};

export const EventCreate = Type.Object(eventFields, { additionalProperties: false });
export const EventPatch = Type.Partial(Type.Object(eventFields), { additionalProperties: false });

export const Scope = Type.Union([Type.Literal("this"), Type.Literal("following"), Type.Literal("all")]);
export const TargetQuery = Type.Object({
  scope: Type.Optional(Scope),
  occurrence: Type.Optional(Type.String()),
});

const Reminder = Type.Object({
  daysBefore: Type.Integer({ minimum: 0, maximum: 60 }),
  time: Type.String({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }),
});

export const Birthday = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    month: Type.Integer(),
    day: Type.Integer(),
    year: Nullable(Type.Integer()),
    notes: Type.String(),
    reminder: Nullable(Reminder),
    nextDate: Type.String(),
    daysUntil: Type.Integer(),
    turns: Nullable(Type.Integer()),
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
);

const birthdayFields = {
  name: Type.String({ minLength: 1, maxLength: 200 }),
  month: Type.Integer({ minimum: 1, maximum: 12 }),
  day: Type.Integer({ minimum: 1, maximum: 31 }),
  year: Type.Optional(Nullable(Type.Integer())),
  notes: Type.Optional(Type.String({ maxLength: 5000 })),
  reminder: Type.Optional(Nullable(Reminder)),
};
export const BirthdayCreate = Type.Object(birthdayFields, { additionalProperties: false });
export const BirthdayPatch = Type.Partial(Type.Object(birthdayFields), { additionalProperties: false });

export const FreeSlot = Type.Object({
  start: Type.String(),
  end: Type.String(),
  startLocal: Type.String(),
  endLocal: Type.String(),
  minutes: Type.Integer(),
});

export const DueReminder = Type.Object({
  id: Type.String(),
  fireAt: Type.String(),
  title: Type.String(),
  body: Type.String(),
  kind: Type.Union([Type.Literal("event"), Type.Literal("birthday")]),
  targetId: Type.String(),
  start: Type.String(),
});

export const ApiToken = Type.Object({
  id: Type.String(),
  name: Type.String(),
  scope: Type.Union([Type.Literal("read"), Type.Literal("read-write")]),
  kind: Type.Union([Type.Literal("api"), Type.Literal("device")]),
  createdAt: Type.String(),
  lastUsedAt: Nullable(Type.String()),
});

export const HistoryEntry = Type.Object({
  id: Type.String(),
  time: Type.String(),
  client: Type.String(),
  action: Type.String(),
  summary: Type.String(),
});

export const ImportResult = Type.Object({
  added: Type.Integer(),
  updated: Type.Integer(),
  skipped: Type.Integer(),
  dropped: Type.Record(Type.String(), Type.Integer()),
});

export const Ok = Type.Object({ ok: Type.Boolean() });
export const IdParam = Type.Object({ id: Type.String() });
