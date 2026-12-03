"use client";

import { AlertTriangle, Calculator, CalendarPlus, ChevronLeft, ChevronRight, Moon, Trash2, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { addDays, fmtAU, fmtDayNum, fmtDow, isValidTime, todayISO } from "@/lib/dates";
import {
  LONG_SHIFT_HOURS,
  MIN_REST_HOURS,
  calcShift,
  findRestWarnings,
  fmtHours,
  fmtMoney,
} from "@/lib/pay";
import { isWeekend, resolveRate, resolveRates, useRoster } from "@/lib/store";
import { deleteShiftWithUndo } from "@/lib/actions";
import { toast } from "@/lib/toast";
import { copyShiftToDay } from "@/lib/actions";
import { addShiftToCalendar, googleCalendarUrl } from "@/lib/reminders";
import type { ISODate, PaymentStatus, Shift } from "@/lib/types";
import { PAYMENT_STATUS_LABEL } from "@/lib/types";
import { BADGE, cn } from "@/lib/ui";
import { Button, Field, IconButton, inputCls } from "./ui";

interface Props {
  open: boolean;
  shift: Shift | null; // null = create
  defaultDate: ISODate;
  onClose: () => void;
}

interface Draft {
  employerId: string;
  site: string;
  date: ISODate;
  start: string;
  end: string;
  breakMins: string;
  hourlyRate: string;
  /** Pay by award bands (weekday / weeknight / Sat / Sun) instead of one flat rate */
  useRates: boolean;
  status: PaymentStatus;
  notes: string;
}

const BREAK_PRESETS = [0, 15, 30, 45, 60];
const STATUSES: PaymentStatus[] = ["scheduled", "worked", "paid"];

export function ShiftModal({ open, shift, defaultDate, onClose }: Props) {
  const { employers, shifts, recurring, addShift, updateShift, reminders } = useRoster();
  const active = employers.filter((e) => !e.archived || e.id === shift?.employerId);
  const [rateTouched, setRateTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const firstRef = useRef<HTMLSelectElement>(null);

  const blank = (): Draft => {
    const emp = active[0];
    const site = emp?.sites[0]?.name ?? "";
    return {
      employerId: emp?.id ?? "",
      site,
      date: defaultDate,
      start: "18:00",
      end: "02:00",
      breakMins: "30",
      hourlyRate: emp ? String(resolveRate(employers, emp.id, site, defaultDate)) : "",
      useRates: emp ? !!resolveRates(employers, emp.id, site) : false,
      status: defaultDate < todayISO() ? "worked" : "scheduled",
      notes: "",
    };
  };

  const [d, setD] = useState<Draft>(blank);

  // Reset form whenever the modal opens
  useEffect(() => {
    if (!open) return;
    setSubmitted(false);
    if (shift) {
      setD({
        employerId: shift.employerId,
        site: shift.site,
        date: shift.date,
        start: shift.start,
        end: shift.end,
        breakMins: String(shift.breakMins),
        hourlyRate: String(shift.hourlyRate),
        useRates: !!shift.rates,
        status: shift.status,
        notes: shift.notes ?? "",
      });
      setRateTouched(true);
    } else {
      setD(blank());
      setRateTouched(false);
    }
    setTimeout(() => firstRef.current?.focus(), 30);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, shift, defaultDate]);

  // Esc to close + scroll lock
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  const employer = employers.find((e) => e.id === d.employerId);

  // Quick-fill: fixed roster patterns first, then recent distinct one-off shifts
  const presets = useMemo(() => {
    type P = { key: string; employerId: string; site: string; start: string; end: string; breakMins: number; rate: number };
    const out: P[] = [];
    const seen = new Set<string>();
    const push = (p: Omit<P, "key">) => {
      const key = `${p.employerId}|${p.site}|${p.start}|${p.end}`;
      if (seen.has(key) || !employers.some((e) => e.id === p.employerId && !e.archived)) return;
      seen.add(key);
      out.push({ ...p, key });
    };
    recurring.filter((r) => r.active).forEach((r) =>
      push({ employerId: r.employerId, site: r.site, start: r.start, end: r.end, breakMins: r.breakMins, rate: r.hourlyRate ?? resolveRate(employers, r.employerId, r.site) })
    );
    [...shifts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30).forEach((x) =>
      push({ employerId: x.employerId, site: x.site, start: x.start, end: x.end, breakMins: x.breakMins, rate: x.hourlyRate })
    );
    return out.slice(0, 8);
  }, [recurring, shifts, employers]);

  const applyPreset = (p: (typeof presets)[number]) => {
    setRateTouched(true);
    setD((prev) => {
      // Employers with a weekend rate get the right rate for the chosen day
      const emp = employers.find((e) => e.id === p.employerId);
      const rate = emp?.weekendRate != null ? resolveRate(employers, p.employerId, p.site, prev.date) : p.rate;
      const useRates = !!resolveRates(employers, p.employerId, p.site);
      return { ...prev, employerId: p.employerId, site: p.site, start: p.start, end: p.end, breakMins: String(p.breakMins), hourlyRate: String(useRates ? emp!.defaultRate : rate), useRates };
    });
  };

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) =>
    setD((prev) => {
      const next = { ...prev, [k]: v };
      // Auto-apply employer/site default rate until the user edits the rate by hand
      if (!rateTouched && (k === "employerId" || k === "site" || k === "date")) {
        if (k === "employerId") {
          const emp = employers.find((e) => e.id === v);
          next.site = emp?.sites[0]?.name ?? "";
        }
        next.hourlyRate = String(resolveRate(employers, next.employerId, next.site, next.date));
        next.useRates = !!resolveRates(employers, next.employerId, next.site);
      } else if (k === "employerId") {
        const emp = employers.find((e) => e.id === v);
        if (!emp?.sites.some((s) => s.name === prev.site)) next.site = emp?.sites[0]?.name ?? "";
      }
      return next;
    });

  // ── Validation + live maths ───────────────────────────
  const breakNum = Number(d.breakMins);
  const timesOk = isValidTime(d.start) && isValidTime(d.end);
  // Award rates: keep the ones saved on this shift; otherwise take the employer's current ones
  const empNow = employers.find((e) => e.id === d.employerId);
  const rates = d.useRates ? (shift?.rates && shift.employerId === d.employerId ? shift.rates : empNow?.penaltyRates) : undefined;
  const rateNum = rates ? rates.weekday : Number(d.hourlyRate);

  const calc = useMemo(
    () => (timesOk ? calcShift({ date: d.date, start: d.start, end: d.end, breakMins: breakNum || 0, hourlyRate: rateNum || 0, rates }) : null),
    [d.date, d.start, d.end, breakNum, rateNum, timesOk, rates]
  );

  const errors: Partial<Record<keyof Draft, string>> = {};
  if (!d.employerId) errors.employerId = "Choose an employer";
  if (!d.site.trim()) errors.site = "Enter the site or venue";
  if (!d.date) errors.date = "Pick a date";
  if (!isValidTime(d.start)) errors.start = "Use HH:MM";
  if (!isValidTime(d.end)) errors.end = "Use HH:MM";
  if (!Number.isFinite(breakNum) || breakNum < 0) errors.breakMins = "0 or more minutes";
  else if (calc && breakNum >= calc.grossMins) errors.breakMins = "Break is longer than the shift";
  if (!Number.isFinite(rateNum) || rateNum <= 0) errors.hourlyRate = "Enter a rate above $0";
  else if (rateNum > 500) errors.hourlyRate = "That looks too high — check the rate";
  const valid = Object.keys(errors).length === 0;

  // Rest-gap check against the rest of the roster, with this draft in place
  const restWarn = useMemo(() => {
    if (!calc || !valid) return null;
    const draft: Shift = {
      id: shift?.id ?? "__draft__",
      employerId: d.employerId,
      site: d.site,
      date: d.date,
      start: d.start,
      end: d.end,
      breakMins: breakNum,
      hourlyRate: rateNum,
      status: d.status,
      createdAt: 0,
      updatedAt: 0,
    };
    const others = shifts.filter((s) => s.id !== draft.id);
    const hits = findRestWarnings([...others, draft]).filter(
      (w) => w.nextShiftId === draft.id || w.prevShiftId === draft.id
    );
    return hits.length ? Math.min(...hits.map((h) => h.gapHours)) : null;
  }, [calc, valid, shifts, shift, d, breakNum, rateNum]);

  const save = () => {
    setSubmitted(true);
    if (!valid) return;
    const payload = {
      employerId: d.employerId,
      site: d.site.trim(),
      date: d.date,
      start: d.start,
      end: d.end,
      breakMins: breakNum,
      hourlyRate: Math.round(rateNum * 100) / 100,
      rates,
      status: d.status,
      notes: d.notes.trim() || undefined,
    };
    if (shift) {
      updateShift(shift.id, payload);
      toast("Shift updated");
    } else {
      const id = addShift(payload);
      toast(`Added ${fmtDow(payload.date)} ${payload.start}–${payload.end}`, {
        label: "Add to calendar",
        run: () => {
          const st = useRoster.getState();
          const added = st.shifts.find((x) => x.id === id);
          if (added) addShiftToCalendar(added, st.employers, st.reminders.lead);
        },
      });
    }
    onClose();
  };

  if (!open) return null;
  const err = (k: keyof Draft) => (submitted ? errors[k] : undefined);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby="shift-modal-title">
      <div className="backdrop-in absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        className="sheet-in pb-safe relative flex max-h-[94dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-[14px] bg-zinc-900 shadow-2xl sm:rounded-[14px] sm:pb-0"
      >
        <span className="mx-auto mt-2 h-1 w-10 rounded-full bg-zinc-700 sm:hidden" aria-hidden />
        {/* iOS sheet nav bar: Cancel · title · primary action */}
        <header className="hairline grid grid-cols-[1fr_auto_1fr] items-center px-4 py-2.5">
          <button type="button" onClick={onClose} className="justify-self-start text-[17px] text-vest active:opacity-60">
            Cancel
          </button>
          <div className="text-center">
            <h2 id="shift-modal-title" className="text-[17px] font-semibold text-zinc-50">
              {shift ? "Edit Shift" : "New Shift"}
            </h2>
            <p className="text-xs text-zinc-400">
              {fmtDow(d.date)} {fmtAU(d.date)}
              {calc?.overnight && ` → ${fmtDow(addDays(d.date, 1))}`}
            </p>
          </div>
          <button
            type="submit"
            disabled={submitted && !valid}
            className="justify-self-end text-[17px] font-semibold text-vest active:opacity-60 disabled:text-zinc-600"
          >
            {shift ? "Done" : "Add"}
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {!shift && presets.length > 0 && (
            <div>
              <p className="mb-1.5 text-sm font-medium text-zinc-300">Quick fill</p>
              <div className="-mx-5 flex gap-2 overflow-x-auto px-5 pb-1">
                {presets.map((p) => {
                  const e = employers.find((x) => x.id === p.employerId);
                  const on = d.employerId === p.employerId && d.site === p.site && d.start === p.start && d.end === p.end;
                  return (
                    <button
                      key={p.key}
                      type="button"
                      onClick={() => applyPreset(p)}
                      className={cn(
                        "flex shrink-0 items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors",
                        on ? "border-vest bg-vest/10" : "border-transparent bg-zinc-800 hover:bg-zinc-700"
                      )}
                    >
                      {e && <span className={cn("h-7 w-1 rounded-full", BADGE[e.color].bar)} />}
                      <span>
                        <span className="block font-display text-base font-semibold leading-tight text-zinc-50">
                          {e?.code} {p.start}–{p.end}
                        </span>
                        <span className="block max-w-[11rem] truncate text-xs text-zinc-400">{p.site}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Employer" error={err("employerId")}>
              <select ref={firstRef} className={inputCls} value={d.employerId} onChange={(e) => set("employerId", e.target.value)}>
                {active.length === 0 && <option value="">Add an employer first</option>}
                {active.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Site / Venue" error={err("site")} hint="Pick a saved site or type a one-off venue">
              <input
                className={inputCls}
                list="site-options"
                value={d.site}
                onChange={(e) => set("site", e.target.value)}
                placeholder="e.g. Marina Mirage"
              />
              <datalist id="site-options">
                {employer?.sites.map((s) => <option key={s.id} value={s.name} />)}
              </datalist>
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <Field label="Date" error={err("date")} className="col-span-2 sm:col-span-1">
              <input type="date" className={inputCls} value={d.date} onChange={(e) => set("date", e.target.value)} />
            </Field>
            <Field label="Start" error={err("start")}>
              <input type="time" className={cn(inputCls, "font-mono")} value={d.start} onChange={(e) => set("start", e.target.value)} />
            </Field>
            <Field label="End" error={err("end")}>
              <input type="time" className={cn(inputCls, "font-mono")} value={d.end} onChange={(e) => set("end", e.target.value)} />
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Unpaid break (mins)" error={err("breakMins")}>
              <input
                type="number"
                min={0}
                step={5}
                inputMode="numeric"
                className={inputCls}
                value={d.breakMins}
                onChange={(e) => set("breakMins", e.target.value)}
              />
              <div className="mt-1.5 flex gap-1">
                {BREAK_PRESETS.map((b) => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => set("breakMins", String(b))}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-xs font-semibold ring-1 ring-inset transition-colors",
                      Number(d.breakMins) === b ? "bg-vest text-vest-ink ring-vest" : "text-zinc-400 ring-zinc-700 hover:bg-zinc-800"
                    )}
                  >
                    {b}m
                  </button>
                ))}
              </div>
            </Field>
            {employer?.penaltyRates && d.useRates && rates ? (
              <Field label="Pay rate">
                <div className="rounded-[10px] bg-zinc-800 px-3 py-2.5 text-[13px] text-zinc-300">
                  <p className="font-semibold text-zinc-50">Award rates</p>
                  <p className="mt-0.5 tabular-nums text-zinc-400">
                    Weekday ${rates.weekday.toFixed(2)} · Weeknight ${rates.weeknight.toFixed(2)} · Sat ${rates.saturday.toFixed(2)} · Sun ${rates.sunday.toFixed(2)}
                  </p>
                  {calc?.bands && (
                    <p className="mt-1.5 tabular-nums text-zinc-200">
                      {(["weekday", "weeknight", "saturday", "sunday"] as const)
                        .filter((b) => calc.bands![b] > 0)
                        .map((b) => `${fmtHours(calc.bands![b])} ${b === "weekday" ? "weekday" : b === "weeknight" ? "weeknight" : b === "saturday" ? "Saturday" : "Sunday"}`)
                        .join(" + ")}{" "}
                      = {fmtMoney(calc.pay)} (avg ${calc.effectiveRate.toFixed(2)}/h)
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setRateTouched(true);
                      setD((prev) => ({ ...prev, useRates: false, hourlyRate: String(calc?.effectiveRate ?? rates.weekday) }));
                    }}
                    className="mt-2 text-[13px] font-semibold text-zinc-50 underline underline-offset-2"
                  >
                    Use one flat rate instead
                  </button>
                </div>
              </Field>
            ) : (
            <Field
              label="Hourly base rate (AUD)"
              error={err("hourlyRate")}
              hint={
                employer
                  ? `Default for this ${employer.weekendRate != null && isWeekend(d.date) ? "weekend " : ""}shift: $${resolveRate(employers, employer.id, d.site, d.date).toFixed(2)}/h${employer.weekendRate != null ? ` (weekdays $${employer.defaultRate.toFixed(2)}, weekends $${employer.weekendRate.toFixed(2)})` : ""}`
                  : undefined
              }
            >
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-zinc-500">$</span>
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  inputMode="decimal"
                  className={cn(inputCls, "pl-7 tabular-nums")}
                  value={d.hourlyRate}
                  onChange={(e) => {
                    setRateTouched(true);
                    set("hourlyRate", e.target.value);
                  }}
                />
              </div>
              {employer?.penaltyRates && (
                <button type="button" onClick={() => setD((prev) => ({ ...prev, useRates: true }))} className="mt-1.5 pl-1 text-[13px] font-semibold text-zinc-50 underline underline-offset-2">
                  Use award rates (weekday / night / weekend)
                </button>
              )}
            </Field>
            )}
          </div>

          <Field label="Payment status">
            <div className="grid grid-cols-3 gap-0.5 rounded-[9px] bg-zinc-800 p-0.5">
              {STATUSES.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => set("status", s)}
                  className={cn(
                    "rounded-[7px] px-2 py-1.5 text-[13px] font-semibold transition-colors",
                    d.status === s ? "bg-zinc-600 text-zinc-50 shadow" : "text-zinc-300"
                  )}
                >
                  {PAYMENT_STATUS_LABEL[s]}
                </button>
              ))}
            </div>
          </Field>

          <Field label="Operational notes" hint="Uniform, parking, access codes, key handover…">
            <textarea
              rows={2}
              className={cn(inputCls, "h-auto py-2")}
              value={d.notes}
              onChange={(e) => set("notes", e.target.value)}
              placeholder="e.g. Black suit. Park on B1. Keys from night supervisor at 06:00."
            />
          </Field>
        </div>

        {/* Live calculation footer */}
        <div className="hairline-t bg-zinc-925 px-5 py-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <div className="flex items-center gap-2 text-zinc-500">
              <Calculator size={15} />
              <span className="text-sm">This shift</span>
            </div>
            <Stat label="Span" value={calc ? fmtHours(calc.grossMins / 60) : "—"} />
            <Stat label="Net paid" value={calc ? fmtHours(calc.netHours) : "—"} />
            <Stat label="Shift value" value={calc && valid ? fmtMoney(calc.pay) : "—"} strong />
            {employer && <span className={cn("ml-auto hidden text-xs sm:block", BADGE[employer.color].text)}>{employer.code}</span>}
          </div>

          <div className="mt-2 flex flex-wrap gap-2">
            {calc?.overnight && (
              <Chip tone="indigo">
                <Moon size={12} /> Overnight — finishes {fmtDow(addDays(d.date, 1))} {d.end}
              </Chip>
            )}
            {calc && calc.netHours > LONG_SHIFT_HOURS && (
              <Chip tone="amber">
                <AlertTriangle size={12} /> Long shift: over {LONG_SHIFT_HOURS}h
              </Chip>
            )}
            {restWarn !== null && (
              <Chip tone="rose">
                <AlertTriangle size={12} />
                {restWarn < 0 ? "Overlaps another shift" : `Only ${fmtHours(restWarn)} rest next to another shift (min ${MIN_REST_HOURS}h)`}
              </Chip>
            )}
          </div>
        </div>

        {shift && (
          <div className="hairline-t grid grid-cols-2 gap-2 px-4 pt-3">
            {([-1, 1] as const).map((off) => {
              const day = addDays(shift.date, off);
              return (
                <button
                  key={off}
                  type="button"
                  onClick={() => {
                    copyShiftToDay(shift.id, off);
                    onClose();
                  }}
                  className="flex h-12 items-center justify-center gap-1.5 rounded-xl bg-zinc-800 px-2 text-[14px] font-semibold text-zinc-50 active:opacity-70"
                >
                  {off < 0 && <ChevronLeft size={17} className="shrink-0" />}
                  <span className="leading-tight">
                    Copy to {off < 0 ? "prev" : "next"} day
                    <span className="block text-[12px] font-medium text-zinc-400">
                      {fmtDow(day)} {fmtDayNum(day)}
                    </span>
                  </span>
                  {off > 0 && <ChevronRight size={17} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        )}
        {shift && (
          <div className="flex items-center gap-2 px-4 pt-2">
            <button
              type="button"
              onClick={() => addShiftToCalendar(shift, employers, reminders.lead)}
              className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-zinc-800 text-[16px] font-semibold text-zinc-50 active:opacity-70"
            >
              <CalendarPlus size={18} /> Add to Calendar
            </button>
            <a
              href={googleCalendarUrl(shift, employers.find((e) => e.id === shift.employerId))}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-11 items-center rounded-xl px-3 text-[14px] font-medium text-zinc-400 active:bg-zinc-800"
            >
              Google
            </a>
          </div>
        )}
        {shift && (
          <div className="hairline-t px-4 py-2">
            <button
              type="button"
              onClick={() => {
                deleteShiftWithUndo(shift.id);
                onClose();
              }}
              className="h-11 w-full rounded-xl text-[17px] text-rose-400 active:bg-zinc-800"
            >
              Delete Shift
            </button>
          </div>
        )}
      </form>
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="text-sm text-zinc-400">{label}</span>
      <span className={cn("font-display", strong ? "text-2xl font-semibold text-vest" : "text-lg font-medium text-zinc-100")}>{value}</span>
    </div>
  );
}

function Chip({ tone, children }: { tone: "indigo" | "amber" | "rose"; children: ReactNode }) {
  const t = {
    indigo: "bg-indigo-500/15 text-indigo-300",
    amber: "bg-amber-500/15 text-amber-300",
    rose: "bg-rose-500/15 text-rose-300",
  }[tone];
  return <span className={cn("inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium", t)}>{children}</span>;
}
