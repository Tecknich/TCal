import { type FormEvent, useMemo, useState } from "react";
import { type Calendar, type EventDetail, type EventInput, type EventOccurrence, type Scope, del, get, patch, post } from "./api";
import {
  type Repeat,
  REMINDER_CHOICES,
  WEEKDAYS,
  WEEKDAY_LABEL,
  addDays,
  buildRrule,
  describeRrule,
  fromLocalInput,
  noRepeat,
  parseRrule,
  reminderLabel,
  shiftSeries,
  toLocalInput,
} from "./lib";
import { Choice, Modal, errText, useToast, withUndo } from "./ui";
import { DateTime } from "luxon";

export interface NewEventDraft {
  start: string; // UTC instant or YYYY-MM-DD
  end: string;
  allDay: boolean;
}

interface Props {
  zone: string;
  calendars: Calendar[];
  /** An occurrence being edited, or a draft for a new event. */
  occurrence?: EventOccurrence;
  draft?: NewEventDraft;
  defaultCalendarId?: string;
  onClose: () => void;
  onSaved: () => void;
}

interface Form {
  title: string;
  calendarId: string;
  allDay: boolean;
  /** datetime-local values (timed) or dates (all-day, end inclusive). */
  start: string;
  end: string;
  location: string;
  notes: string;
  repeat: Repeat;
  reminders: number[];
}

function formFrom(p: Props, zone: string, writable: Calendar[]): Form {
  const o = p.occurrence;
  const src = o ?? { ...p.draft!, title: "", location: "", notes: "", rrule: null, reminders: [10], calendarId: p.defaultCalendarId ?? writable[0]?.id ?? "" };
  const allDay = src.allDay;
  return {
    title: src.title,
    calendarId: src.calendarId,
    allDay,
    start: allDay ? src.start.slice(0, 10) : toLocalInput(src.start, zone),
    end: allDay ? addDays(src.end.slice(0, 10), -1) : toLocalInput(src.end, zone),
    location: src.location,
    notes: src.notes,
    repeat: parseRrule(src.rrule, allDay, zone),
    reminders: o ? [...o.reminders] : allDay ? [] : [10],
  };
}

/** Form values → API start/end (UTC instants, or dates with an exclusive end). */
function times(f: Form, zone: string): { start: string; end: string } {
  if (f.allDay) return { start: f.start, end: addDays(f.end || f.start, 1) };
  return { start: fromLocalInput(f.start, zone), end: fromLocalInput(f.end, zone) };
}

export function EventDialog(props: Props) {
  const { zone, occurrence: occ } = props;
  const toast = useToast();
  const writable = props.calendars.filter((c) => !c.builtin);
  const initial = useMemo(() => formFrom(props, zone, writable), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [f, setF] = useState<Form>(initial);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<null | { kind: "save" | "delete"; allowThis: boolean; resolve: (s: Scope | null) => void }>(null);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((x) => ({ ...x, [k]: v }));

  const askScope = (kind: "save" | "delete", allowThis = true) => new Promise<Scope | null>((resolve) => setAsk({ kind, allowThis, resolve }));

  const toggleAllDay = (allDay: boolean) => {
    setF((x) => {
      if (allDay === x.allDay) return x;
      if (allDay) return { ...x, allDay, start: x.start.slice(0, 10), end: (x.end || x.start).slice(0, 10) };
      const start = `${x.start.slice(0, 10)}T09:00`;
      return { ...x, allDay, start, end: `${x.start.slice(0, 10)}T10:00`, reminders: x.reminders.length ? x.reminders : [10] };
    });
  };

  const changeStart = (v: string) => {
    // Keep the length when the start moves, like other calendars do.
    setF((x) => {
      if (!v) return { ...x, start: v };
      if (x.allDay) {
        const len = Math.max(0, DateTime.fromISO(x.end).diff(DateTime.fromISO(x.start), "days").days);
        return { ...x, start: v, end: DateTime.fromISO(v).plus({ days: len }).toISODate()! };
      }
      const len = DateTime.fromISO(x.end).diff(DateTime.fromISO(x.start)).as("minutes");
      return { ...x, start: v, end: DateTime.fromISO(v).plus({ minutes: len > 0 ? len : 60 }).toFormat("yyyy-LL-dd'T'HH:mm") };
    });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    if (!f.title.trim()) return setErr("Give the event a title.");
    let t: { start: string; end: string };
    try {
      t = times(f, zone);
    } catch {
      return setErr("Check the start and end.");
    }
    if (t.end <= t.start && !f.allDay) return setErr("The end must be after the start.");
    if (f.allDay && t.end <= t.start) return setErr("The last day can't be before the first.");
    if (f.allDay && f.end < f.start) return setErr("The last day can't be before the first.");
    if (f.repeat.freq === "custom" && !f.repeat.raw.trim()) return setErr("Enter the repeat rule, or choose another repeat option.");
    const rrule = buildRrule(f.repeat, f.allDay, zone);

    setBusy(true);
    try {
      if (!occ) {
        const body: EventInput = {
          calendarId: f.calendarId,
          title: f.title.trim(),
          location: f.location,
          notes: f.notes,
          allDay: f.allDay,
          ...t,
          rrule,
          reminders: f.reminders,
        };
        await post("/events", body);
        toast("Event saved");
        props.onSaved();
        return;
      }

      // Only send what changed.
      const was = times(initial, zone);
      const ch: EventInput = {};
      if (f.title.trim() !== initial.title) ch.title = f.title.trim();
      if (f.location !== initial.location) ch.location = f.location;
      if (f.notes !== initial.notes) ch.notes = f.notes;
      if (f.calendarId !== initial.calendarId) ch.calendarId = f.calendarId;
      if (f.allDay !== initial.allDay) ch.allDay = f.allDay;
      const timesChanged = t.start !== was.start || t.end !== was.end || f.allDay !== initial.allDay;
      if (timesChanged) Object.assign(ch, t);
      if (JSON.stringify(f.reminders) !== JSON.stringify(initial.reminders)) ch.reminders = f.reminders;
      if (JSON.stringify(f.repeat) !== JSON.stringify(initial.repeat)) ch.rrule = rrule;
      if (!Object.keys(ch).length) {
        props.onClose();
        return;
      }

      let undo: () => Promise<void>;
      if (!occ.recurring) {
        undo = await withUndo(() => patch(`/events/${encodeURIComponent(occ.eventId)}`, ch));
      } else {
        const allowThis = ch.calendarId === undefined && ch.rrule === undefined && ch.allDay === undefined;
        const scope = await askScope("save", allowThis);
        if (!scope) return;
        if (scope === "all" && timesChanged && ch.allDay === undefined) {
          const series = await get<EventDetail>(`/events/${encodeURIComponent(occ.eventId)}`);
          Object.assign(ch, shiftSeries(series, { start: occ.start }, t));
        }
        const id = scope === "all" ? occ.eventId : occ.id;
        undo = await withUndo(() => patch(`/events/${encodeURIComponent(id)}?scope=${scope}`, ch));
      }
      toast("Event saved", { action: { label: "Undo", run: () => void undo().then(props.onSaved) } });
      props.onSaved();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!occ) return;
    setErr("");
    let scope: Scope | null = "all";
    if (occ.recurring) {
      scope = await askScope("delete");
      if (!scope) return;
    }
    setBusy(true);
    try {
      const id = scope === "all" ? occ.eventId : occ.id;
      const undo = await withUndo(() => del(`/events/${encodeURIComponent(id)}${occ.recurring ? `?scope=${scope}` : ""}`));
      toast("Event deleted", { action: { label: "Undo", run: () => void undo().then(props.onSaved) } });
      props.onSaved();
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };

  const r = f.repeat;
  const setR = (p: Partial<Repeat>) => set("repeat", { ...r, ...p });
  const repeatSummary = describeRrule(buildRrule(r, f.allDay, zone), f.allDay, zone);
  const startDay = f.start ? DateTime.fromISO(f.start.slice(0, 10)) : null;

  return (
    <>
      <Modal
        title={occ ? "Edit event" : "New event"}
        onClose={props.onClose}
        footer={
          <>
            {occ && (
              <button type="button" className="btn danger left" onClick={remove} disabled={busy}>
                Delete
              </button>
            )}
            <button type="button" className="btn" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" form="event-form" className="btn primary" disabled={busy}>
              Save
            </button>
          </>
        }
      >
        <form id="event-form" onSubmit={save} className="stack">
          <input className="title-input" placeholder="Add title" aria-label="Title" value={f.title} onChange={(e) => set("title", e.target.value)} autoFocus={!occ} maxLength={500} />
          <div className="row wrap">
            <label className="check">
              <input type="checkbox" checked={f.allDay} onChange={(e) => toggleAllDay(e.target.checked)} /> All day
            </label>
            <span className="muted small">Times in {zone.replaceAll("_", " ")}</span>
          </div>
          <div className="row wrap">
            <label className="grow">
              {f.allDay ? "First day" : "Starts"}
              <input type={f.allDay ? "date" : "datetime-local"} value={f.start} onChange={(e) => changeStart(e.target.value)} required />
            </label>
            <label className="grow">
              {f.allDay ? "Last day" : "Ends"}
              <input type={f.allDay ? "date" : "datetime-local"} value={f.end} onChange={(e) => set("end", e.target.value)} required />
            </label>
          </div>

          <label>
            Repeat
            <select
              value={r.freq}
              onChange={(e) => {
                const freq = e.target.value as Repeat["freq"];
                if (freq === "none") return set("repeat", noRepeat());
                const byday = freq === "WEEKLY" && !r.byday.length && startDay ? [WEEKDAYS[startDay.weekday - 1]] : r.byday;
                setR({ freq, byday, raw: freq === "custom" ? r.raw || buildRrule({ ...r, freq: r.freq === "none" ? "WEEKLY" : r.freq }, f.allDay, zone) || "" : r.raw });
              }}
            >
              <option value="none">Does not repeat</option>
              <option value="DAILY">Daily</option>
              <option value="WEEKLY">Weekly</option>
              <option value="MONTHLY">Monthly</option>
              <option value="YEARLY">Yearly</option>
              <option value="custom">Custom rule…</option>
            </select>
          </label>
          {r.freq !== "none" && r.freq !== "custom" && (
            <fieldset className="repeat">
              <div className="row wrap">
                <label className="inline">
                  Every
                  <input type="number" min={1} max={999} value={r.interval} onChange={(e) => setR({ interval: Math.max(1, Number(e.target.value) || 1) })} className="num" />
                  {{ DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" }[r.freq]}
                  {r.interval > 1 ? "s" : ""}
                </label>
              </div>
              {r.freq === "WEEKLY" && (
                <div className="weekdays" role="group" aria-label="Days of the week">
                  {WEEKDAYS.map((d) => (
                    <button
                      type="button"
                      key={d}
                      aria-pressed={r.byday.includes(d)}
                      className={r.byday.includes(d) ? "on" : ""}
                      onClick={() => setR({ byday: r.byday.includes(d) ? r.byday.filter((x) => x !== d) : [...r.byday, d] })}
                    >
                      {WEEKDAY_LABEL[d].slice(0, 2)}
                    </button>
                  ))}
                </div>
              )}
              <div className="row wrap">
                <label className="inline">
                  Ends
                  <select value={r.end} onChange={(e) => setR({ end: e.target.value as Repeat["end"], until: r.until || addDays(f.start.slice(0, 10), 90) })}>
                    <option value="never">Never</option>
                    <option value="until">On date</option>
                    <option value="count">After a number of times</option>
                  </select>
                </label>
                {r.end === "until" && <input type="date" aria-label="Last date" value={r.until} onChange={(e) => setR({ until: e.target.value })} required />}
                {r.end === "count" && (
                  <input type="number" aria-label="Number of times" min={1} max={9999} className="num" value={r.count} onChange={(e) => setR({ count: Math.max(1, Number(e.target.value) || 1) })} />
                )}
              </div>
              <p className="muted small">{repeatSummary}</p>
            </fieldset>
          )}
          {r.freq === "custom" && (
            <label>
              Repeat rule (RFC 5545)
              <input value={r.raw} onChange={(e) => setR({ raw: e.target.value })} placeholder="FREQ=MONTHLY;BYDAY=TU;BYSETPOS=1" />
            </label>
          )}

          <label>
            Calendar
            <select value={f.calendarId} onChange={(e) => set("calendarId", e.target.value)}>
              {writable.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Location
            <input value={f.location} onChange={(e) => set("location", e.target.value)} maxLength={1000} />
          </label>
          <label>
            Notes
            <textarea value={f.notes} onChange={(e) => set("notes", e.target.value)} rows={3} maxLength={20000} />
          </label>

          <div>
            <div className="label">Reminders</div>
            <ul className="chips">
              {f.reminders.map((m) => (
                <li key={m}>
                  {reminderLabel(m)}
                  <button type="button" aria-label={`Remove reminder ${reminderLabel(m)}`} onClick={() => set("reminders", f.reminders.filter((x) => x !== m))}>
                    ✕
                  </button>
                </li>
              ))}
              <li className="add">
                <select
                  aria-label="Add reminder"
                  value=""
                  onChange={(e) => {
                    const m = Number(e.target.value);
                    if (!Number.isNaN(m) && e.target.value !== "") set("reminders", [...new Set([...f.reminders, m])].sort((a, b) => a - b));
                  }}
                >
                  <option value="">+ Add reminder</option>
                  {REMINDER_CHOICES.filter((m) => !f.reminders.includes(m)).map((m) => (
                    <option key={m} value={m}>
                      {reminderLabel(m)}
                    </option>
                  ))}
                </select>
              </li>
            </ul>
          </div>
          {err && <p className="error" role="alert">{err}</p>}
        </form>
      </Modal>
      {ask && (
        <ScopeChoice
          kind={ask.kind}
          allowThis={ask.allowThis}
          onDone={(s) => {
            ask.resolve(s);
            setAsk(null);
          }}
        />
      )}
    </>
  );
}

export function ScopeChoice(props: { kind: "save" | "delete" | "move"; allowThis?: boolean; onDone: (s: Scope | null) => void }) {
  const verb = props.kind === "delete" ? "Delete" : props.kind === "move" ? "Move" : "Change";
  return (
    <Choice<Scope>
      title={`${verb} repeating event`}
      confirm={props.kind === "delete" ? "Delete" : "OK"}
      options={[
        { value: "this", label: "This event", disabled: props.allowThis === false, note: props.allowThis === false ? "(not for calendar, repeat or all-day changes)" : undefined },
        { value: "following", label: "This and following events" },
        { value: "all", label: "All events" },
      ]}
      onDone={props.onDone}
    />
  );
}
