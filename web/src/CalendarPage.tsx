import type { DateSelectArg, EventApi, EventClickArg, EventDropArg, EventInput as FcEvent, EventSourceFuncArg } from "@fullcalendar/core";
import dayGridPlugin from "@fullcalendar/daygrid";
import interactionPlugin, { type DateClickArg, type EventResizeDoneArg } from "@fullcalendar/interaction";
import listPlugin from "@fullcalendar/list";
import luxonPlugin from "@fullcalendar/luxon3";
import FullCalendar from "@fullcalendar/react";
import timeGridPlugin from "@fullcalendar/timegrid";
import { DateTime } from "luxon";
import { type FormEvent, type TouchEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Calendar, type EventDetail, type EventInput, type EventOccurrence, type Occurrence, type Scope, get, patch, qs } from "./api";
import { hasNativeChrome, onChromeAction, setChrome, sheetOpened } from "./chrome";
import { EventDialog, type NewEventDraft, ScopeChoice } from "./EventDialog";
import { addDays, shiftSeries } from "./lib";
import { errText, useToast, withUndo } from "./ui";

export type ViewName = "dayGridMonth" | "timeGridWeek" | "timeGridDay" | "listWeek";
const VIEWS: { id: ViewName; label: string; short: string }[] = [
  { id: "dayGridMonth", label: "Month", short: "M" },
  { id: "timeGridWeek", label: "Week", short: "W" },
  { id: "timeGridDay", label: "Day", short: "D" },
  { id: "listWeek", label: "Agenda", short: "A" },
];

// iPhone: the weekday letter over the day number, like the iPhone's own calendar.
// FullCalendar's dates are wall-clock times stored as UTC here (named time zone).
const dayHead = (a: { date: Date; view: { type: string } }) => (
  <span className="day-head">
    <small>{a.date.toLocaleDateString("en-US", { weekday: a.view.type === "timeGridDay" ? "long" : "narrow", timeZone: "UTC" })}</small>
    <b>{a.date.getUTCDate()}</b>
  </span>
);

const narrow = () => window.matchMedia("(max-width: 760px)").matches;

function toFc(o: Occurrence, cals: Map<string, Calendar>): FcEvent {
  const color = cals.get(o.calendarId)?.color ?? "#039be5";
  return {
    id: o.id,
    title: o.title,
    start: o.start,
    end: o.end,
    allDay: o.allDay,
    backgroundColor: color,
    borderColor: color,
    editable: o.kind === "event",
    classNames: o.kind === "birthday" ? ["ev-birthday"] : o.kind === "holiday" ? ["ev-holiday"] : [],
    extendedProps: { occ: o },
  };
}

interface Props {
  zone: string;
  calendars: Calendar[];
  refreshKey: number;
  onCalendarsChanged: () => void;
  /** Shows a calendar as shown/hidden at once, before the server answers. */
  onVisibility: (id: string, visible: boolean) => void;
  onOpenBirthday: (id: string) => void;
  sidebarOpen: boolean;
  setSidebarOpen: (v: boolean) => void;
}

export function CalendarPage(props: Props) {
  const { zone, calendars } = props;
  const toast = useToast();
  const ref = useRef<FullCalendar>(null);
  const [view, setView] = useState<ViewName>(() => (localStorage.getItem("tcal.view") as ViewName) || (narrow() ? "listWeek" : "timeGridWeek"));
  const [title, setTitle] = useState("");
  const [editing, setEditing] = useState<null | { occurrence?: EventOccurrence; draft?: NewEventDraft }>(null);
  const [move, setMove] = useState<null | { resolve: (s: Scope | null) => void; allowThis: boolean }>(null);
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<Occurrence[] | null>(null);
  const [searching, setSearching] = useState(false);
  // iPhone app: the search field shows when the native search button is tapped.
  const native = hasNativeChrome();
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);

  const calMap = useMemo(() => new Map(calendars.map((c) => [c.id, c])), [calendars]);
  const visibleIds = useMemo(() => calendars.filter((c) => c.visible).map((c) => c.id), [calendars]);
  const api = () => ref.current?.getApi();

  // Refetch when calendars, their visibility, or anything on the server changed.
  const visKey = visibleIds.join(",") + "|" + calendars.map((c) => c.color).join(",");
  useEffect(() => {
    api()?.refetchEvents();
  }, [visKey, props.refreshKey]);

  const fetchEvents = useCallback(
    async (info: EventSourceFuncArg): Promise<FcEvent[]> => {
      if (!visibleIds.length) return [];
      const r = await get<{ items: Occurrence[] }>(`/events${qs({ from: info.startStr, to: info.endStr, calendar: visibleIds.join(",") })}`);
      return r.items.map((o) => toFc(o, calMap));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visKey],
  );
  const eventSource = useMemo(
    () => ({
      events: (info: EventSourceFuncArg, ok: (e: FcEvent[]) => void, fail: (e: Error) => void) =>
        void fetchEvents(info).then(ok, (e) => {
          fail(e);
          toast(errText(e), { error: true });
        }),
    }),
    [fetchEvents, toast],
  );

  const changeView = (v: ViewName) => {
    setView(v);
    localStorage.setItem("tcal.view", v);
    api()?.changeView(v);
  };

  const refresh = () => api()?.refetchEvents();

  // iPhone app: the native bars show the current view and send their taps here.
  useEffect(() => setChrome({ view }), [view]);
  useEffect(() => (props.sidebarOpen ? sheetOpened() : undefined), [props.sidebarOpen]);
  const actions = useRef<(a: Parameters<Parameters<typeof onChromeAction>[0]>[0]) => void>(() => {});
  actions.current = (a) => {
    if (a.action === "today") api()?.today();
    else if (a.action === "view") changeView(a.view);
    else if (a.action === "create") createNow();
    else if (a.action === "calendars") props.setSidebarOpen(true);
    else if (a.action === "search") {
      if (searchOpen) closeSearch();
      else {
        setSearchOpen(true);
        setTimeout(() => searchInput.current?.focus(), 50);
      }
    }
  };
  useEffect(() => onChromeAction((a) => actions.current(a)), []);
  const closeSearch = () => {
    setSearchOpen(false);
    setResults(null);
    setSearch("");
  };

  // iPhone app: swipe sideways on the calendar to go to the previous or next month, week or day.
  const swipe = useRef<{ x: number; y: number; t: number } | null>(null);
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    swipe.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, t: Date.now() } : null;
  };
  const onTouchEnd = (e: TouchEvent) => {
    const s = swipe.current;
    swipe.current = null;
    if (!s || !native || view === "listWeek") return;
    const t = e.changedTouches[0];
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (Date.now() - s.t < 600 && Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy)) dx < 0 ? api()?.next() : api()?.prev();
  };

  const openOccurrence = (o: Occurrence) => {
    if (o.kind === "birthday") props.onOpenBirthday(o.birthdayId);
    else if (o.kind === "holiday")
      toast(
        `${o.title}: ${o.holidayType === "federal" ? (o.observed ? "federal holiday, observed on this weekday" : "US federal holiday") : "observance, not a day off"}`,
      );
    else setEditing({ occurrence: o });
  };

  const onClick = (a: EventClickArg) => {
    a.jsEvent.preventDefault();
    openOccurrence(a.event.extendedProps.occ as Occurrence);
  };

  // With a named time zone, FullCalendar's Date objects are "UTC-coerced"
  // (wall-clock time stored as UTC), so read its ISO strings, which carry the real offset.
  const utc = (iso: string) => DateTime.fromISO(iso, { setZone: true }).toUTC().toISO({ suppressMilliseconds: true })!;

  const onSelect = (a: DateSelectArg) => {
    api()?.unselect();
    if (a.allDay) setEditing({ draft: { start: a.startStr.slice(0, 10), end: a.endStr.slice(0, 10), allDay: true } });
    else setEditing({ draft: { start: utc(a.startStr), end: utc(a.endStr), allDay: false } });
  };

  const onDateClick = (a: DateClickArg) => {
    // Month view: a tap on a day starts an event at 9:00 that day.
    if (a.view.type !== "dayGridMonth") return;
    const day = a.dateStr.slice(0, 10);
    const s = DateTime.fromISO(`${day}T09:00`, { zone });
    setEditing({ draft: { start: s.toUTC().toISO()!, end: s.plus({ hours: 1 }).toUTC().toISO()!, allDay: false } });
  };

  const createNow = () => {
    const d = api()?.getDate();
    const day = d ? DateTime.fromISO(DateTime.fromJSDate(d, { zone: "utc" }).toISODate()!, { zone }) : DateTime.now().setZone(zone);
    const now = DateTime.now().setZone(zone);
    const base = day.hasSame(now, "day") ? now.plus({ hours: 1 }).startOf("hour") : day.set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
    setEditing({ draft: { start: base.toUTC().toISO()!, end: base.plus({ hours: 1 }).toUTC().toISO()!, allDay: false } });
  };

  /** Drag-to-move and drag-to-resize. */
  const onChangeTimes = async (ev: EventApi, revert: () => void) => {
    const occ = ev.extendedProps.occ as Occurrence;
    if (occ.kind !== "event") return revert();
    const allDay = ev.allDay;
    const start = allDay ? ev.startStr.slice(0, 10) : utc(ev.startStr);
    const end = allDay
      ? ev.endStr
        ? ev.endStr.slice(0, 10)
        : addDays(start, 1)
      : ev.endStr
        ? utc(ev.endStr)
        : new Date(new Date(start).getTime() + 3600_000).toISOString();
    const body: EventInput = { start, end };
    if (allDay !== occ.allDay) body.allDay = allDay;
    try {
      let undo: () => Promise<void>;
      if (!occ.recurring) {
        undo = await withUndo(() => patch(`/events/${encodeURIComponent(occ.eventId)}`, body));
      } else {
        const scope = await new Promise<Scope | null>((resolve) => setMove({ resolve, allowThis: body.allDay === undefined }));
        setMove(null);
        if (!scope) return revert();
        if (scope === "all" && body.allDay === undefined) {
          const series = await get<EventDetail>(`/events/${encodeURIComponent(occ.eventId)}`);
          Object.assign(body, shiftSeries(series, { start: occ.start }, { start, end }));
        }
        const id = scope === "all" ? occ.eventId : occ.id;
        undo = await withUndo(() => patch(`/events/${encodeURIComponent(id)}?scope=${scope}`, body));
      }
      toast("Event moved", { action: { label: "Undo", run: () => void undo().then(refresh) } });
      refresh();
    } catch (e) {
      revert();
      toast(errText(e), { error: true });
    }
  };

  const toggleCalendar = async (c: Calendar) => {
    props.onVisibility(c.id, !c.visible);
    try {
      await patch(`/calendars/${encodeURIComponent(c.id)}`, { visible: !c.visible });
    } catch (e) {
      toast(errText(e), { error: true });
    }
    props.onCalendarsChanged();
  };

  const runSearch = async (e?: FormEvent) => {
    e?.preventDefault();
    const q = search.trim();
    if (!q) return setResults(null);
    setSearching(true);
    try {
      const r = await get<{ items: Occurrence[] }>(`/events${qs({ q })}`);
      setResults(r.items);
    } catch (err) {
      toast(errText(err), { error: true });
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    if (results) void runSearch();
  }, [props.refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const fmtWhen = (o: Occurrence) => {
    if (o.allDay) {
      const s = DateTime.fromISO(o.start);
      const last = DateTime.fromISO(addDays(o.end, -1));
      return s.hasSame(last, "day") ? s.toFormat("ccc d LLL yyyy") : `${s.toFormat("d LLL")} – ${last.toFormat("d LLL yyyy")}`;
    }
    const s = DateTime.fromISO(o.start).setZone(zone);
    const e = DateTime.fromISO(o.end).setZone(zone);
    return `${s.toFormat("ccc d LLL yyyy, HH:mm")} – ${e.hasSame(s, "day") ? e.toFormat("HH:mm") : e.toFormat("d LLL HH:mm")}`;
  };

  return (
    <div className="cal-page">
      <aside className={`sidebar${props.sidebarOpen ? " open" : ""}`} aria-label="Calendars">
        <button
          type="button"
          className="btn primary create"
          onClick={() => {
            props.setSidebarOpen(false);
            createNow();
          }}
        >
          + Create
        </button>
        <h3>My calendars</h3>
        <ul className="cal-list">
          {calendars.map((c) => (
            <li key={c.id}>
              <label>
                <input type="checkbox" checked={c.visible} onChange={() => toggleCalendar(c)} style={{ accentColor: c.color }} />
                <span className="swatch" style={{ background: c.color }} aria-hidden="true" />
                {c.name}
              </label>
            </li>
          ))}
        </ul>
        <a href="#/settings" className="muted small" onClick={() => props.setSidebarOpen(false)}>
          Manage calendars
        </a>
      </aside>
      {props.sidebarOpen && <div className="scrim" onClick={() => props.setSidebarOpen(false)} />}

      <section className="cal-main">
        <div className="toolbar">
          <div className="nav">
            <button type="button" className="btn" onClick={() => api()?.today()}>
              Today
            </button>
            <button type="button" className="icon-btn" aria-label="Previous" onClick={() => api()?.prev()}>
              ‹
            </button>
            <button type="button" className="icon-btn" aria-label="Next" onClick={() => api()?.next()}>
              ›
            </button>
            <h2 className="cal-title">{title}</h2>
          </div>
          <form className={`search-form${searchOpen ? " open" : ""}`} role="search" onSubmit={runSearch}>
            <input
              ref={searchInput}
              type="search"
              placeholder="Search events"
              aria-label="Search events"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                if (!e.target.value) setResults(null);
              }}
            />
            {native && searchOpen && (
              <button type="button" className="link cancel" onClick={closeSearch}>
                Cancel
              </button>
            )}
          </form>
          <div className="views" role="tablist" aria-label="View">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" role="tab" aria-selected={view === v.id} className={view === v.id ? "on" : ""} onClick={() => changeView(v.id)}>
                {v.label}
              </button>
            ))}
          </div>
        </div>

        {results && (
          <div className="results" aria-label="Search results">
            <div className="results-head">
              <strong>{searching ? "Searching…" : `${results.length} result${results.length === 1 ? "" : "s"} for “${search.trim()}”`}</strong>
              <button
                type="button"
                className="link"
                onClick={() => {
                  setResults(null);
                  setSearch("");
                }}
              >
                Close
              </button>
            </div>
            <ul>
              {results.map((o) => (
                <li key={o.id}>
                  <button type="button" onClick={() => openOccurrence(o)}>
                    <span className="swatch" style={{ background: calMap.get(o.calendarId)?.color }} aria-hidden="true" />
                    <span className="grow">
                      <span className="r-title">{o.title}</span>
                      <span className="muted small">
                        {fmtWhen(o)}
                        {o.kind === "event" && o.location ? ` · ${o.location}` : ""}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="link small"
                    onClick={() => {
                      api()?.gotoDate(o.start.slice(0, 10));
                      setResults(null);
                    }}
                  >
                    Show
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="fc-wrap" hidden={!!results} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
          <FullCalendar
            ref={ref}
            plugins={[dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, luxonPlugin]}
            initialView={view}
            timeZone={zone}
            headerToolbar={false}
            height="100%"
            firstDay={1}
            nowIndicator
            selectable
            selectMirror
            editable
            eventResizableFromStart
            forceEventDuration
            dayMaxEvents
            navLinks
            // The iPhone app follows the phone's 12/24-hour setting, like its date and time pickers.
            eventTimeFormat={native ? { hour: "numeric", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit", hour12: false }}
            slotLabelFormat={native ? { hour: "numeric" } : { hour: "2-digit", minute: "2-digit", hour12: false }}
            scrollTime="07:30:00"
            longPressDelay={350}
            eventSources={[eventSource]}
            datesSet={(a) => setTitle(a.view.title)}
            select={onSelect}
            dateClick={onDateClick}
            eventClick={onClick}
            eventDrop={(a: EventDropArg) => void onChangeTimes(a.event, a.revert)}
            eventResize={(a: EventResizeDoneArg) => void onChangeTimes(a.event, a.revert)}
            noEventsContent="Nothing planned"
            views={{
              listWeek: { listDayFormat: { weekday: "long", day: "numeric", month: "long" }, listDaySideFormat: false },
              // iPhone: "Mon 14" above the week's columns, like the iPhone's own calendar.
              ...(native ? { timeGridWeek: { dayHeaderContent: dayHead }, timeGridDay: { dayHeaderContent: dayHead } } : {}),
            }}
          />
        </div>
        <button type="button" className="fab" aria-label="Create event" onClick={createNow}>
          +
        </button>
      </section>

      {editing && (
        <EventDialog
          zone={zone}
          calendars={calendars}
          occurrence={editing.occurrence}
          draft={editing.draft}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
            if (results) void runSearch();
          }}
        />
      )}
      {move && <ScopeChoice kind="move" allowThis={move.allowThis} onDone={move.resolve} />}
    </div>
  );
}
