// Building blocks of the dialogs: modal frame, labelled fields, multilingual fields.
import type { LocalizedText } from '@wirewright/core';
import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { tr } from '../i18n.js';
import { LineInput, showBreaks } from '../lineInput.js';
import { useEditor, useStore } from '../store.js';

/** A copy of `set` with `value` added (on) or removed. */
export function toggle<T>(set: ReadonlySet<T>, value: T, on: boolean): Set<T> {
  const next = new Set(set);
  if (on) next.add(value);
  else next.delete(value);
  return next;
}

/** Shown for a value that differs between the selected items; left alone, it stays as it is. */
export const MIXED = '<-->';

export function Modal({
  title,
  children,
  onOk,
  okLabel = 'OK',
  wide,
  full,
  onCancel,
  onEscape,
}: {
  title: string;
  children: ReactNode;
  onOk?: () => void;
  okLabel?: string;
  wide?: boolean;
  /** Nearly the whole window (editors). */
  full?: boolean;
  /** Called instead of just closing (Cancel, Esc, click outside). */
  onCancel?: () => void;
  /** Esc does this instead of cancelling (e.g. accept with a default). */
  onEscape?: () => void;
}) {
  const store = useStore();
  // Errors (e.g. a tag that already exists) show in the dialog too: the status bar is behind the backdrop.
  const message = useEditor((s) => s.message);
  const [before] = useState(message);
  const error = message?.error && message !== before ? message.text : null;
  const close = () => (onCancel ? onCancel() : store.set({ dialog: null }));
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  const formRef = useRef<HTMLFormElement>(null);
  // A dialog opened by a click on the canvas (placing a text or a contact) loses the focus its
  // field took to the page right after, when the browser handles the mouse press: give it back.
  useEffect(() => {
    const form = formRef.current;
    const intended = form?.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const timer = setTimeout(() => {
      if (!form || form.contains(document.activeElement)) return;
      const first = intended ?? form.querySelector<HTMLElement>('textarea, input:not([type=checkbox]):not([type=radio]):not([disabled]), select');
      first?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && (escapeRef.current ? escapeRef.current() : store.set({ dialog: null }));
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      {/* noValidate: number steps are only for the arrow keys; a value like 1.5 mm² must not block OK. */}
      <form
        ref={formRef}
        noValidate
        className={full ? 'modal full' : wide ? 'modal wide' : 'modal'}
        onSubmit={(e) => {
          e.preventDefault();
          onOk?.();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') (onEscape ?? close)();
        }}
      >
        <h3>{title}</h3>
        <div className="modal-body">{children}</div>
        <div className="modal-buttons">
          {error && (
            <span className="modal-error" role="alert">
              {error}
            </span>
          )}
          <button type="button" onClick={close}>
            {onOk ? tr('Cancel') : tr('Close')}
          </button>
          {onOk && (
            <button type="submit" className="primary">
              {okLabel}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** A decimal number typed with a point or a comma ("0,75"); empty or invalid text gives undefined. */
export function parseDecimal(text: string): number | undefined {
  const t = text.trim().replace(',', '.');
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Text field for a decimal number. Keeps what is typed ("0", "0,", "0,7") while the
 * value follows it, so numbers below 1 and decimal commas can be entered. With
 * `positive`, zero and negative numbers give undefined (the schema wants > 0).
 */
export function DecimalInput({
  value,
  onValue,
  positive,
  ...rest
}: { value: number | undefined; onValue: (value: number | undefined) => void; positive?: boolean } & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type'
>) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  const [shown, setShown] = useState(value);
  const emitted = useRef<{ value: number | undefined } | null>(null);
  // Follow changes from outside (another field, a generated value), not the ones typed here.
  if (value !== shown) {
    setShown(value);
    if (!emitted.current || emitted.current.value !== value) setText(value === undefined ? '' : String(value));
  }
  return (
    <input
      inputMode="decimal"
      {...rest}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        let parsed = parseDecimal(e.target.value);
        if (parsed === undefined && e.target.value.trim() !== '') return; // not a number (yet)
        if (positive && parsed !== undefined && parsed <= 0) parsed = undefined;
        emitted.current = { value: parsed };
        onValue(parsed);
      }}
      onBlur={(e) => {
        // Text the value did not take (letters, 0 for a positive number, out of range): show the value.
        if (parseDecimal(text) !== value) setText(value === undefined ? '' : String(value));
        rest.onBlur?.(e);
      }}
    />
  );
}

export function texts(text: LocalizedText | undefined, languages: string[]): Record<string, string> {
  return Object.fromEntries(languages.map((l) => [l, typeof text === 'string' ? text : (text?.[l] ?? '')]));
}

export function toLocalized(values: Record<string, string>): LocalizedText | null {
  const entries = Object.entries(values).filter(([, v]) => v !== '');
  return entries.length === 0 ? null : Object.fromEntries(entries);
}

/**
 * One multilingual text: a single field for the language selected in the toolbar. The other
 * languages are kept and shown below; they are edited in the Translations window.
 */
export function LanguageFields({
  label,
  values,
  onChange,
  mixed,
}: {
  label: string;
  values: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  /** Languages whose value differs between the edited items (shown as <-->). */
  mixed?: ReadonlySet<string>;
}) {
  const selected = useEditor((s) => s.language);
  const language = selected in values ? selected : (Object.keys(values)[0] ?? selected);
  const others = Object.entries(values).filter(([l, v]) => l !== language && v !== '');
  return (
    <Field label={`${label} (${language})`}>
      <LineInput value={values[language] ?? ''} placeholder={mixed?.has(language) ? MIXED : undefined} onChange={(v) => onChange({ ...values, [language]: v })} />
      {others.length > 0 && <span className="translations-hint">{others.map(([l, v]) => `${l}: ${showBreaks(v)}`).join(' · ')}</span>}
    </Field>
  );
}

