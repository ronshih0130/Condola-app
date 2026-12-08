"use client";

import React, { useEffect, useRef, useState } from "react";
import { KitIcon } from "./icons";
import { Notice } from "./notice";
import { useRovingRadio } from "./roving";

/** §4 Field. Label above (--fs-small 500), the approved 「（必填）」/「（選填）」 as plain text after it; 44px input with
 * 16px text (no iOS zoom), 1.5px --c-border-strong, --r-md; help below. An error sets aria-invalid, turns the border
 * --c-danger and replaces the help with the error sentence (i-alert), linked by aria-describedby. Normally a field
 * that cannot change is ReadOnlyField (plain text); locked preserves native controls for an in-progress form retry. */
type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, "id" | "className" | "aria-invalid" | "aria-describedby" | "disabled" | "readOnly">;
type AreaProps = Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "id" | "className" | "aria-invalid" | "aria-describedby" | "disabled" | "readOnly">;
type SelectProps = Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "id" | "className" | "aria-invalid" | "aria-describedby" | "disabled">;

export function fieldIds(id: string) {
  return { help: `${id}-help`, error: `${id}-error`, label: `${id}-label` };
}

export function Field({ id, label, mark, help, error, multiline, input, area, select, locked }: {
  id: string; label: React.ReactNode; mark?: React.ReactNode; help?: React.ReactNode; error?: React.ReactNode;
  multiline?: boolean; input?: InputProps; area?: AreaProps; select?: SelectProps;
  /** MGT-143-AC3: keep the same controls, but prevent editing a durable retry attempt. */
  locked?: boolean;
}) {
  const ids = fieldIds(id);
  const describedBy = error ? ids.error : help ? ids.help : undefined;
  const shared = { id, className: "v3k-input", "aria-invalid": error ? true : undefined, "aria-describedby": describedBy, disabled: locked || undefined } as const;
  return <div className="v3k v3k-field" data-kit-field={id}>
    <label className="v3k-field-label" htmlFor={id} id={ids.label}>{label}{mark ? <span className="v3k-field-mark">{mark}</span> : null}</label>
    {select ? <select {...select} {...shared} /> : multiline ? <textarea {...area} {...shared} /> : <input {...input} {...shared} />}
    {error ? <p className="v3k-field-error" id={ids.error}><KitIcon name="i-alert" />{error}</p>
      : help ? <p className="v3k-field-help" id={ids.help}>{help}</p> : null}
  </div>;
}

/** §4 唯讀: no input box, the label as usual and the value as plain text (data-components §5). */
export function ReadOnlyField({ id, label, children }: { id: string; label: React.ReactNode; children: React.ReactNode }) {
  return <dl className="v3k v3k-field" data-kit-field={id} data-readonly="">
    <dt className="v3k-field-label" id={`${id}-label`}>{label}</dt>
    <dd className="v3k-field-value">{children}</dd>
  </dl>;
}

/** §4 欄位間距: --sp-4 between fields and between columns of one row. */
export function FieldRow({ children }: { children: React.ReactNode }) {
  return <div className="v3k v3k-field-row">{children}</div>;
}

export type CardOption = { value: string; label: string; description?: string };

/** §4 選項卡 (lab .optc): options that need a description. A radio dot that fills when chosen plus the --c-brand
 * border and --c-brand-soft fill, so the choice is never shown by colour alone. Roving tabindex radiogroup. */
export function OptionCards({ id, label, options, value, defaultValue = null, onChange, name }: {
  id: string; label: React.ReactNode; options: readonly CardOption[]; value?: string | null; defaultValue?: string | null;
  onChange?: (value: string) => void; name?: string;
}) {
  const [own, setOwn] = useState<string | null>(defaultValue);
  const selected = value === undefined ? own : value;
  const select = (next: string) => { if (value === undefined) setOwn(next); if (next !== selected) onChange?.(next); };
  const radio = useRovingRadio(options.map(option => option.value), selected, select);
  const labelId = `${id}-label`;
  return <div className="v3k v3k-field" data-kit-field={id}>
    <span className="v3k-field-label" id={labelId}>{label}</span>
    <div className="v3k-optcards" role="radiogroup" aria-labelledby={labelId}>
      {options.map((option, index) => {
        const { ref, ...rest } = radio(index);
        const descId = option.description ? `${id}-${option.value}-desc` : undefined;
        return <button key={option.value} type="button" className="v3k-optcard" ref={ref} {...rest} aria-describedby={descId} data-value={option.value}>
          <span className="v3k-optcard-dot" aria-hidden="true" />
          <span className="v3k-optcard-text"><span>{option.label}</span>
            {option.description ? <span className="v3k-optcard-desc" id={descId}>{option.description}</span> : null}</span>
        </button>;
      })}
    </div>
    {name ? <input type="hidden" name={name} value={selected ?? ""} /> : null}
  </div>;
}

/** §4: on a failed submit the focus moves to the first field in document order whose input is aria-invalid. */
export function focusFirstError(root: ParentNode | null | undefined): HTMLElement | null {
  const first = root?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? null;
  first?.focus();
  return first;
}

/** A form that keeps every entered value, moves focus to the first error each time `errorKey` changes, and shows
 * the approved whole-form failure (「沒有存成功，請再試一次。」 + 「再試一次」) above the fields when `formError` is set. */
export function KitForm({ errorKey, formError, onSubmit, children, noValidate = true, ...rest }: {
  errorKey?: number; formError?: { message: React.ReactNode; retryLabel: React.ReactNode; onRetry: () => void } | null;
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void; children: React.ReactNode; noValidate?: boolean;
  "aria-label"?: string; "aria-labelledby"?: string; "data-testid"?: string;
}) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => { if (errorKey) focusFirstError(ref.current); }, [errorKey]);
  return <form ref={ref} className="v3k v3k-fields" noValidate={noValidate} onSubmit={onSubmit} aria-label={rest["aria-label"]}
    aria-labelledby={rest["aria-labelledby"]} data-testid={rest["data-testid"]}>
    {formError ? <Notice tone="danger" live="assertive" actions={<button type="button" className="v3k v3k-btn v3k-btn-text" onClick={formError.onRetry}>{formError.retryLabel}</button>}>{formError.message}</Notice> : null}
    {children}
  </form>;
}
