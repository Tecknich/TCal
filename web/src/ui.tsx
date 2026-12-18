import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { get, post } from "./api";
import { sheetOpened } from "./chrome";

// ---------- modal ----------

export function Modal(props: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    // On iPhone a focused field brings up the keyboard, so only a field marked autofocus gets focus there.
    const ios = document.documentElement.classList.contains("ios");
    const first = ref.current?.querySelector<HTMLElement>(ios ? "[autofocus]" : "[autofocus], input, select, textarea, button");
    first?.focus();
    const closeSheet = sheetOpened();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      closeSheet();
      prev?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className={`modal${props.wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={props.title} ref={ref}>
        <div className="modal-head">
          <h2>{props.title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={props.onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  );
}

/** Asks a question with a few answers; resolves to the chosen value, or null when dismissed. */
export function Choice<T extends string>(props: {
  title: string;
  text?: string;
  options: { value: T; label: string; disabled?: boolean; note?: string }[];
  confirm?: string;
  onDone: (v: T | null) => void;
}) {
  const first = props.options.find((o) => !o.disabled)?.value ?? null;
  const [v, setV] = useState<T | null>(first);
  return (
    <Modal
      title={props.title}
      onClose={() => props.onDone(null)}
      footer={
        <>
          <button type="button" className="btn" onClick={() => props.onDone(null)}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!v} onClick={() => props.onDone(v)}>
            {props.confirm ?? "OK"}
          </button>
        </>
      }
    >
      {props.text && <p>{props.text}</p>}
      <div className="radio-list">
        {props.options.map((o) => (
          <label key={o.value} className={o.disabled ? "disabled" : ""}>
            <input type="radio" name="choice" value={o.value} checked={v === o.value} disabled={o.disabled} onChange={() => setV(o.value)} />
            <span>
              {o.label}
              {o.note && <small className="muted"> {o.note}</small>}
            </span>
          </label>
        ))}
      </div>
    </Modal>
  );
}

// ---------- toasts ----------

interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
  error?: boolean;
}
type ToastFn = (text: string, opts?: { action?: Toast["action"]; error?: boolean }) => void;
const ToastCtx = createContext<ToastFn>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const show = useCallback<ToastFn>((text, opts = {}) => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-2), { id, text, ...opts }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), opts.action ? 8000 : 4500);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.error ? " error" : ""}`}>
            <span>{t.text}</span>
            {t.action && (
              <button
                type="button"
                onClick={() => {
                  setToasts((x) => x.filter((y) => y.id !== t.id));
                  t.action!.run();
                }}
              >
                {t.action.label}
              </button>
            )}
            <button type="button" className="toast-x" aria-label="Dismiss" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
              ✕
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/**
 * Wraps a change so the toast can undo it: notes the newest history entry
 * right after the change, and Undo reverts exactly that entry.
 */
export async function withUndo(change: () => Promise<unknown>): Promise<() => Promise<void>> {
  await change();
  const { items } = await get<{ items: { id: string }[] }>("/history?limit=1");
  const id = items[0]?.id;
  return async () => {
    if (id) await post(`/history/${encodeURIComponent(id)}/revert`);
  };
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
