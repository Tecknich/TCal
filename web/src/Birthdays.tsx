import { type FormEvent, useCallback, useEffect, useState } from "react";
import { type Birthday, type BirthdayInput, del, get, patch, post } from "./api";
import { MONTHS, daysAway, daysInMonth } from "./lib";
import { Modal, errText, useToast } from "./ui";
import { DateTime } from "luxon";

export function BirthdaysPage(props: { onOpen: (id: string | null) => void; refreshKey: number }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Birthday[] | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await get<{ items: Birthday[] }>(`/birthdays${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
      setItems(r.items);
      setErr("");
    } catch (e) {
      setErr(errText(e));
    }
  }, [q]);

  useEffect(() => {
    const t = setTimeout(load, q ? 200 : 0);
    return () => clearTimeout(t);
  }, [load, props.refreshKey, q]);

  return (
    <section className="page birthdays">
      <div className="page-head">
        <h1>Birthdays</h1>
        <button type="button" className="btn primary" onClick={() => props.onOpen(null)}>
          + Add birthday
        </button>
      </div>
      <input type="search" className="search" placeholder="Search birthdays" aria-label="Search birthdays" value={q} onChange={(e) => setQ(e.target.value)} />
      {err && <p className="error">{err}</p>}
      {items && items.length === 0 && (
        <p className="empty">{q ? "No birthdays match." : "No birthdays yet. Add one, and it will show on the calendar every year."}</p>
      )}
      <ul className="bday-list">
        {items?.map((b) => (
          <li key={b.id}>
            <button type="button" className="bday-row" onClick={() => props.onOpen(b.id)}>
              <span className="avatar" aria-hidden="true">
                {b.name.trim().charAt(0).toUpperCase()}
              </span>
              <span className="bday-main">
                <span className="bday-name">{b.name}</span>
                <span className="muted small">
                  {b.day} {MONTHS[b.month - 1]}
                  {b.year ? ` ${b.year}` : ""}
                  {b.turns != null ? ` · turns ${b.turns}` : ""}
                </span>
              </span>
              <span className={`bday-when${b.daysUntil === 0 ? " today" : ""}`}>
                {daysAway(b.daysUntil)}
                <span className="muted small">{DateTime.fromISO(b.nextDate).toFormat("ccc d LLL")}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

interface Form {
  name: string;
  month: number;
  day: number;
  year: string;
  notes: string;
  remind: boolean;
  daysBefore: number;
  time: string;
}

export function BirthdayDialog(props: { id: string | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState<Form | null>(props.id ? null : { name: "", month: 1, day: 1, year: "", notes: "", remind: true, daysBefore: 0, time: "09:00" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((x) => (x ? { ...x, [k]: v } : x));

  useEffect(() => {
    if (!props.id) return;
    get<Birthday>(`/birthdays/${encodeURIComponent(props.id)}`)
      .then((b) =>
        setF({
          name: b.name,
          month: b.month,
          day: b.day,
          year: b.year ? String(b.year) : "",
          notes: b.notes,
          remind: !!b.reminder,
          daysBefore: b.reminder?.daysBefore ?? 0,
          time: b.reminder?.time ?? "09:00",
        }),
      )
      .catch((e) => setErr(errText(e)));
  }, [props.id]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!f) return;
    setErr("");
    if (!f.name.trim()) return setErr("Enter a name.");
    const year = f.year.trim() ? Number(f.year) : null;
    if (year !== null && (!Number.isInteger(year) || year < 1800 || year > new Date().getFullYear())) return setErr("Check the year, or leave it empty.");
    if (f.day > daysInMonth(f.month, f.month === 2 && year === null ? 2024 : year)) return setErr("That day doesn't exist in that month.");
    const body: BirthdayInput = {
      name: f.name.trim(),
      month: f.month,
      day: f.day,
      year,
      notes: f.notes,
      reminder: f.remind ? { daysBefore: f.daysBefore, time: f.time } : null,
    };
    setBusy(true);
    try {
      if (props.id) await patch(`/birthdays/${encodeURIComponent(props.id)}`, body);
      else await post("/birthdays", body);
      toast("Birthday saved");
      props.onSaved();
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!props.id) return;
    setBusy(true);
    try {
      const id = props.id;
      await del(`/birthdays/${encodeURIComponent(id)}`);
      toast(`Birthday deleted`, { action: { label: "Undo", run: () => void post(`/birthdays/${encodeURIComponent(id)}/restore`).then(props.onSaved) } });
      props.onSaved();
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };

  const maxDay = f ? daysInMonth(f.month, 2024) : 31;
  return (
    <Modal
      title={props.id ? "Edit birthday" : "Add birthday"}
      onClose={props.onClose}
      footer={
        <>
          {props.id && (
            <button type="button" className="btn danger left" onClick={remove} disabled={busy}>
              Delete
            </button>
          )}
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" form="bday-form" className="btn primary" disabled={busy || !f}>
            Save
          </button>
        </>
      }
    >
      {!f ? (
        err ? <p className="error">{err}</p> : <p className="muted">Loading…</p>
      ) : (
        <form id="bday-form" className="stack" onSubmit={save}>
          <label>
            Name
            <input value={f.name} onChange={(e) => set("name", e.target.value)} maxLength={200} required autoFocus />
          </label>
          <div className="row wrap">
            <label className="grow">
              Day
              <select value={f.day} onChange={(e) => set("day", Number(e.target.value))}>
                {Array.from({ length: maxDay }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label className="grow">
              Month
              <select value={f.month} onChange={(e) => setF((x) => x && { ...x, month: Number(e.target.value), day: Math.min(x.day, daysInMonth(Number(e.target.value), 2024)) })}>
                {MONTHS.map((m, i) => (
                  <option key={m} value={i + 1}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label className="grow">
              Year <span className="muted small">(optional)</span>
              <input inputMode="numeric" value={f.year} onChange={(e) => set("year", e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder="for the age" />
            </label>
          </div>
          {f.month === 2 && f.day === 29 && <p className="muted small">Shown on 28 February in years without a 29th.</p>}
          <label>
            Notes
            <textarea value={f.notes} onChange={(e) => set("notes", e.target.value)} rows={2} maxLength={5000} />
          </label>
          <label className="check">
            <input type="checkbox" checked={f.remind} onChange={(e) => set("remind", e.target.checked)} /> Remind me
          </label>
          {f.remind && (
            <div className="row wrap">
              <select aria-label="When" value={f.daysBefore} onChange={(e) => set("daysBefore", Number(e.target.value))}>
                <option value={0}>On the day</option>
                <option value={1}>1 day before</option>
                <option value={2}>2 days before</option>
                <option value={3}>3 days before</option>
                <option value={7}>1 week before</option>
                <option value={14}>2 weeks before</option>
              </select>
              <label className="inline">
                at
                <input type="time" value={f.time} onChange={(e) => set("time", e.target.value)} required />
              </label>
            </div>
          )}
          {err && <p className="error" role="alert">{err}</p>}
        </form>
      )}
    </Modal>
  );
}
