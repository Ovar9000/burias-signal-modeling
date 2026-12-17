import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Check } from 'lucide-react';

/**
 * Full-width Precision Instrument Slider:
 * Clean label on left, editable IBM Plex Mono readout on right,
 * tactile bar thumb and Signal Brass progress track.
 */
export function HairlineSlider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  decimals?: number;
  secondaryValue?: string;
  onChange: (value: number) => void;
}) {
  const {
    label,
    value,
    min,
    max,
    step = 1,
    unit = '',
    decimals = 0,
    secondaryValue,
    onChange,
  } = props;
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(max - min, 1e-6)) * 100));

  const commit = () => {
    setEditing(false);
    const parsed = Number(draft);
    if (Number.isFinite(parsed)) {
      onChange(Math.max(min, Math.min(max, parsed)));
    }
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[12.5px]">
        <label htmlFor={id} className="text-[var(--ink-secondary)] font-normal truncate">
          {label}
        </label>
        <div className="flex items-center gap-1.5 shrink-0">
          {secondaryValue && (
            <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
              {secondaryValue}
            </span>
          )}
          {editing ? (
            <input
              type="number"
              autoFocus
              min={min}
              max={max}
              step={step}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit();
                if (e.key === 'Escape') setEditing(false);
              }}
              aria-label={`${label} numeric input`}
              className="w-16 text-right font-mono-num text-[12px] px-1 py-0 rounded-[2px] bg-[var(--glass-surface-hover)] border border-[var(--accent-brass)] text-[var(--ink-primary)] focus:outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                setDraft(value.toFixed(decimals));
                setEditing(true);
              }}
              title="Click to type exact value"
              className="font-mono-num text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] px-1 py-0.5 -mr-1 rounded-[2px] spatial-transition cursor-text"
            >
              {value.toFixed(decimals)}
              {unit ? ` ${unit}` : ''}
            </button>
          )}
        </div>
      </div>

      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="hairline-slider"
        style={{ '--slider-pct': `${pct}%` } as React.CSSProperties}
      />
    </div>
  );
}

/**
 * Architectural Segmented Switch (crisp beveled track with Signal Brass active cell).
 */
export function SegmentedControl<T extends string>(props: {
  options: ReadonlyArray<{ value: T; label: string; kbd?: string }>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: 'xs' | 'sm';
  fullWidth?: boolean;
}) {
  const { options, value, onChange, ariaLabel, size = 'sm', fullWidth = false } = props;
  const pad = size === 'xs' ? 'px-2.5 py-1 text-[12px]' : 'px-3 py-1.5 text-[12.5px]';

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`inline-flex items-center rounded-[2px] bg-[var(--glass-surface)] border border-[var(--glass-border)] p-0.5 gap-0.5 ${
        fullWidth ? 'w-full' : ''
      }`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`${pad} ${
              fullWidth ? 'flex-1 justify-center' : ''
            } inline-flex items-center gap-1.5 rounded-[2px] font-medium whitespace-nowrap cursor-pointer spatial-transition ${
              active
                ? 'bg-[var(--active-bg)] text-[var(--active-fg)]'
                : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)]'
            }`}
          >
            <span>{opt.label}</span>
            {opt.kbd && (
              <kbd
                className={`font-mono-num text-[10px] px-1 rounded-[2px] ${
                  active
                    ? 'bg-black/15 text-[var(--active-fg)]'
                    : 'bg-[var(--glass-surface-hover)] text-[var(--ink-muted)]'
                }`}
              >
                {opt.kbd}
              </kbd>
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Architectural Popover Selector (replaces raw HTML <select>).
 */
export function GlassSelect<T extends string>(props: {
  label?: string;
  options: ReadonlyArray<{ value: T; label: string; meta?: string }>;
  value: T;
  onChange: (value: T) => void;
  placeholder?: string;
  align?: 'left' | 'right';
}) {
  const { label, options, value, onChange, placeholder = 'Select...', align = 'left' } = props;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative space-y-1">
      {label && <div className="text-[12px] text-[var(--ink-secondary)]">{label}</div>}
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[2px] bg-[var(--glass-surface)] hover:bg-[var(--glass-surface-hover)] border border-[var(--glass-border)] text-[12.5px] text-[var(--ink-primary)] cursor-pointer spatial-transition"
      >
        <span className="truncate font-medium">{selected?.label ?? placeholder}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0 spatial-transition ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className={`absolute z-50 mt-1 min-w-full w-max max-w-[290px] max-h-56 overflow-y-auto rf-scroll instrument-surface-strong instrument-panel p-1 space-y-0.5 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {options.map((opt) => {
            const isSel = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSel}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[2px] text-left text-[12px] cursor-pointer spatial-transition ${
                  isSel
                    ? 'bg-[var(--active-soft-bg)] text-[var(--ink-primary)] font-medium'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--glass-surface-hover)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate">{opt.label}</div>
                  {opt.meta && (
                    <div className="text-[10.5px] font-mono-num text-[var(--ink-muted)] truncate">
                      {opt.meta}
                    </div>
                  )}
                </div>
                {isSel && <Check className="w-3.5 h-3.5 shrink-0 text-[var(--accent-brass)]" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Tactile Rocker Toggle Row */
export function ToggleRow(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: string;
}) {
  const { label, checked, onChange, hint } = props;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="w-full flex items-center justify-between gap-3 py-1 text-left cursor-pointer group"
    >
      <div className="min-w-0">
        <div className="text-[12.5px] text-[var(--ink-primary)] group-hover:opacity-90">
          {label}
        </div>
        {hint && <div className="text-[11px] text-[var(--ink-muted)]">{hint}</div>}
      </div>
      <span className="spatial-switch" data-checked={checked ? 'true' : 'false'} />
    </button>
  );
}

/** Collapsible Section Divider */
export function AccordionSection(props: {
  title: string;
  meta?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const { title, meta, defaultOpen = false, children } = props;
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="border-t border-[var(--glass-border)] pt-2.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between gap-2 text-left cursor-pointer group py-0.5"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">{title}</span>
          {meta && (
            <span className="font-mono-num text-[11px] text-[var(--ink-muted)] truncate">
              {meta}
            </span>
          )}
        </div>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0 spatial-transition ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>
      {open && <div className="pt-3 space-y-3">{children}</div>}
    </div>
  );
}
