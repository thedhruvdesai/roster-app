"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { addDays, startOfWeek, todayISO } from "./dates";
import { DEFAULT_EMPLOYERS, BORDER_MON_WED, BORDER_RATES, DEFAULT_RECURRING, JR_EMPLOYER, PIERIS_EMPLOYER, PSG_EMPLOYER, RETIRED_EMPLOYER_IDS, SAI_EMPLOYER } from "./mock";
import { calcShift } from "./pay";
import type { Employer, ISODate, PaymentStatus, RecurringShift, Shift, WeekNote } from "./types";
import type { ThemeId } from "./themes";
import { DEFAULT_REMINDERS, type ReminderSettings } from "./reminders";

export type Tab = "roster" | "pay" | "employers";

const uid = (p: string) =>
  `${p}_${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10)}`;

export type ShiftInput = Omit<Shift, "id" | "createdAt" | "updatedAt">;
const skipKey = (recId: string, date: ISODate) => `${recId}|${date}`;

interface RosterState {
  employers: Employer[];
  shifts: Shift[];
  recurring: RecurringShift[];
  /** "recurringId|date" occurrences the user deleted, so they aren't regenerated */
  skipped: string[];
  weekNotes: Record<ISODate, WeekNote>;

  tab: Tab;
  theme: ThemeId;
  setTheme: (t: ThemeId) => void;
  reminders: ReminderSettings;
  setReminders: (patch: Partial<ReminderSettings>) => void;
  weekStart: ISODate;

  setTab: (t: Tab) => void;
  setWeek: (iso: ISODate) => void;
  shiftWeek: (delta: number) => void;
  goToCurrentWeek: () => void;

  addShift: (s: ShiftInput) => string;
  updateShift: (id: string, patch: Partial<ShiftInput>) => void;
  deleteShift: (id: string) => void;
  /** Puts a deleted shift back (for Undo) */
  restoreShift: (shift: Shift) => void;
  duplicateShift: (id: string, dayOffset?: number) => string | null;
  setShiftStatus: (ids: string[], status: PaymentStatus) => void;

  /** Creates any missing fixed-roster shifts between from and to (inclusive) */
  ensureRecurring: (from: ISODate, to: ISODate) => void;
  upsertRecurring: (r: Omit<RecurringShift, "id"> & { id?: string }) => void;
  deleteRecurring: (id: string) => void;

  upsertEmployer: (e: Omit<Employer, "id"> & { id?: string }) => string;
  deleteEmployer: (id: string) => { ok: boolean; reason?: string };

  setWeekNote: (weekStart: ISODate, patch: Partial<Omit<WeekNote, "weekStart">>) => void;

  resetToDefaults: () => void;
  clearAll: () => void;
}

function defaults() {
  return { employers: DEFAULT_EMPLOYERS, recurring: DEFAULT_RECURRING, shifts: [] as Shift[], skipped: [] as string[], weekNotes: {} };
}

/** Future, untouched, still-scheduled occurrences of a pattern — safe to regenerate */
const isRegenerable = (s: Shift, recId: string, today: ISODate) =>
  s.recurringId === recId && !s.customised && s.status === "scheduled" && s.date >= today;

export const useRoster = create<RosterState>()(
  persist(
    (set, get) => ({
      ...defaults(),
      tab: "roster",
      theme: "base",
      setTheme: (theme) => set({ theme }),
      reminders: DEFAULT_REMINDERS,
      setReminders: (patch) => set((s) => ({ reminders: { ...s.reminders, ...patch } })),
      weekStart: startOfWeek(todayISO()),

      setTab: (tab) => set({ tab }),
      setWeek: (iso) => set({ weekStart: startOfWeek(iso) }),
      shiftWeek: (delta) => set({ weekStart: addDays(get().weekStart, delta * 7) }),
      goToCurrentWeek: () => set({ weekStart: startOfWeek(todayISO()) }),

      addShift: (input) => {
        const id = uid("sh");
        const now = Date.now();
        set((s) => ({ shifts: [...s.shifts, { ...input, id, createdAt: now, updatedAt: now }] }));
        return id;
      },
      updateShift: (id, patch) =>
        set((s) => ({
          shifts: s.shifts.map((x) =>
            x.id === id ? { ...x, ...patch, customised: x.recurringId ? true : x.customised, updatedAt: Date.now() } : x
          ),
        })),
      deleteShift: (id) =>
        set((s) => {
          const sh = s.shifts.find((x) => x.id === id);
          return {
            shifts: s.shifts.filter((x) => x.id !== id),
            skipped: sh?.recurringId ? [...s.skipped, skipKey(sh.recurringId, sh.date)] : s.skipped,
          };
        }),
      restoreShift: (shift) =>
        set((s) => ({
          shifts: s.shifts.some((x) => x.id === shift.id) ? s.shifts : [...s.shifts, shift],
          skipped: shift.recurringId ? s.skipped.filter((k) => k !== skipKey(shift.recurringId!, shift.date)) : s.skipped,
        })),
      duplicateShift: (id, dayOffset = 1) => {
        const src = get().shifts.find((x) => x.id === id);
        if (!src) return null;
        const { id: _i, createdAt: _c, updatedAt: _u, recurringId: _r, customised: _cu, ...rest } = src;
        const date = addDays(src.date, dayOffset);
        // Employers with a separate weekend rate get the right rate for the new day (award-rated shifts split by hours anyway)
        const emp = get().employers.find((e) => e.id === src.employerId);
        const hourlyRate =
          !src.rates && emp?.weekendRate != null && src.hourlyRate === resolveRate(get().employers, src.employerId, src.site, src.date)
            ? resolveRate(get().employers, src.employerId, src.site, date)
            : src.hourlyRate;
        return get().addShift({ ...rest, hourlyRate, date, status: "scheduled" });
      },
      setShiftStatus: (ids, status) =>
        set((s) => ({
          shifts: s.shifts.map((x) => (ids.includes(x.id) ? { ...x, status, updatedAt: Date.now() } : x)),
        })),

      ensureRecurring: (from, to) => {
        const { recurring, shifts, skipped, employers } = get();
        const skip = new Set(skipped);
        const have = new Set(shifts.filter((s) => s.recurringId).map((s) => skipKey(s.recurringId!, s.date)));
        const now = Date.now();
        const created: Shift[] = [];

        for (const r of recurring) {
          if (!r.active || !r.weekdays.length) continue;
          const emp = employers.find((e) => e.id === r.employerId);
          if (!emp) continue;
          let d = from < r.startDate ? r.startDate : from;
          const last = r.endDate && r.endDate < to ? r.endDate : to;
          for (; d <= last; d = addDays(d, 1)) {
            const dow = (new Date(d + "T00:00:00").getDay() + 6) % 7;
            if (!r.weekdays.includes(dow as RecurringShift["weekdays"][number])) continue;
            const key = skipKey(r.id, d);
            if (skip.has(key) || have.has(key)) continue;
            const rate = r.hourlyRate ?? resolveRate(employers, r.employerId, r.site, d);
            // A pattern with its own fixed rate stays flat; otherwise award rates apply if the employer has them
            const rates = r.hourlyRate == null ? resolveRates(employers, r.employerId, r.site) : undefined;
            const base = { date: d, start: r.start, end: r.end, breakMins: r.breakMins, hourlyRate: rate, rates };
            created.push({
              id: uid("sh"),
              employerId: r.employerId,
              site: r.site,
              ...base,
              status: calcShift(base).endAt.getTime() < now ? "worked" : "scheduled",
              notes: r.notes,
              recurringId: r.id,
              createdAt: now,
              updatedAt: now,
            });
            have.add(key);
          }
        }
        if (created.length) set((s) => ({ shifts: [...s.shifts, ...created] }));
      },

      upsertRecurring: (r) => {
        const id = r.id ?? uid("rec");
        const today = todayISO();
        set((s) => {
          const next = { ...r, id } as RecurringShift;
          const exists = s.recurring.some((x) => x.id === id);
          return {
            recurring: exists ? s.recurring.map((x) => (x.id === id ? next : x)) : [...s.recurring, next],
            // Drop untouched future occurrences so they regenerate with the new pattern
            shifts: s.shifts.filter((x) => !isRegenerable(x, id, today)),
          };
        });
      },
      deleteRecurring: (id) => {
        const today = todayISO();
        set((s) => ({
          recurring: s.recurring.filter((x) => x.id !== id),
          // Past and hand-edited shifts stay as history; future generated ones go
          shifts: s.shifts
            .filter((x) => !isRegenerable(x, id, today))
            .map((x) => (x.recurringId === id ? { ...x, recurringId: undefined, customised: undefined } : x)),
          skipped: s.skipped.filter((k) => !k.startsWith(`${id}|`)),
        }));
      },

      upsertEmployer: (e) => {
        const id = e.id ?? uid("emp");
        set((s) => {
          const exists = s.employers.some((x) => x.id === id);
          const next = { ...e, id } as Employer;
          return { employers: exists ? s.employers.map((x) => (x.id === id ? next : x)) : [...s.employers, next] };
        });
        return id;
      },
      deleteEmployer: (id) => {
        const used = get().shifts.filter((s) => s.employerId === id).length;
        const rec = get().recurring.filter((r) => r.employerId === id).length;
        if (used || rec)
          return {
            ok: false,
            reason: `${used ? `${used} shift${used > 1 ? "s" : ""}` : ""}${used && rec ? " and " : ""}${rec ? `${rec} fixed roster pattern${rec > 1 ? "s" : ""}` : ""} still use this employer. Archive it instead.`,
          };
        set((s) => ({ employers: s.employers.filter((x) => x.id !== id) }));
        return { ok: true };
      },

      setWeekNote: (weekStart, patch) =>
        set((s) => {
          const prev = s.weekNotes[weekStart] ?? { weekStart, text: "", timesheetSubmitted: false, updatedAt: 0 };
          return { weekNotes: { ...s.weekNotes, [weekStart]: { ...prev, ...patch, updatedAt: Date.now() } } };
        }),

      resetToDefaults: () => set({ ...defaults(), weekStart: startOfWeek(todayISO()) }),
      clearAll: () => set({ shifts: [], skipped: [], weekNotes: {} }),
    }),
    {
      // v2 key: starts fresh with real employers instead of the old demo data
      name: "shiftdesk-roster-v2",
      version: 12,
      // Adds employers introduced after a device first saved its data, without touching anything else
      migrate: (persisted, version) => {
        const st = (persisted ?? {}) as { employers?: Employer[]; theme?: string; recurring?: RecurringShift[]; shifts?: Shift[]; skipped?: string[] };
        if (version < 3 && Array.isArray(st.employers) && !st.employers.some((e) => e.id === SAI_EMPLOYER.id)) {
          st.employers = [...st.employers, SAI_EMPLOYER];
        }
        // v4: SAI rate confirmed at $35. Only replaces the old $30 placeholder, never a rate edited by hand.
        if (version < 4 && Array.isArray(st.employers)) {
          st.employers = st.employers.map((e) =>
            e.id === SAI_EMPLOYER.id && e.defaultRate === 30 ? { ...e, defaultRate: SAI_EMPLOYER.defaultRate } : e
          );
        }
        // v5: Signal becomes the default look; devices still on the old default move over
        if (version < 5 && (!st.theme || st.theme === "onyx")) st.theme = "signal";
        // v6: Base (Uber-style) becomes the default look
        if (version < 6 && (!st.theme || st.theme === "signal")) st.theme = "base";
        // v7: only Base, Signal and Platinum remain; anything else falls back to Base
        if (version < 7 && !["base", "signal", "platinum"].includes(st.theme as string)) st.theme = "base";
        // v8: PSG Security added ($27/h)
        if (version < 8 && Array.isArray(st.employers) && !st.employers.some((e) => e.id === PSG_EMPLOYER.id)) {
          st.employers = [...st.employers, PSG_EMPLOYER];
        }
        // v9: JR Security added ($30 weekdays / $35 weekends); CityView removed
        if (version < 9 && Array.isArray(st.employers)) {
          if (!st.employers.some((e) => e.id === JR_EMPLOYER.id)) st.employers = [...st.employers, JR_EMPLOYER];
          const today = todayISO();
          const gone = new Set(RETIRED_EMPLOYER_IDS);
          const recIds = new Set((st.recurring ?? []).filter((r) => gone.has(r.employerId)).map((r) => r.id));
          st.recurring = (st.recurring ?? []).filter((r) => !recIds.has(r.id));
          st.skipped = (st.skipped ?? []).filter((k) => !recIds.has(k.split("|")[0]));
          // Upcoming CityView shifts go; worked and paid ones stay as pay history
          st.shifts = (st.shifts ?? [])
            .filter((x) => !(gone.has(x.employerId) && x.status === "scheduled" && x.date >= today))
            .map((x) => (x.recurringId && recIds.has(x.recurringId) ? { ...x, recurringId: undefined, customised: undefined } : x));
          const keep = new Set(st.shifts.map((x) => x.employerId));
          st.employers = st.employers
            .filter((e) => !gone.has(e.id) || keep.has(e.id))
            .map((e) => (gone.has(e.id) ? { ...e, archived: true } : e));
        }
        // v10: Border Security moves to award rates (weekday/weeknight/Sat/Sun). Paid shifts stay as they were.
        if (version < 10 && Array.isArray(st.employers)) {
          st.employers = st.employers.map((e) =>
            e.id === "emp_border" ? { ...e, defaultRate: BORDER_RATES.weekday, penaltyRates: BORDER_RATES } : e
          );
          st.shifts = (st.shifts ?? []).map((x) =>
            x.employerId === "emp_border" && x.status !== "paid" && x.hourlyRate === 33.75
              ? { ...x, hourlyRate: BORDER_RATES.weekday, rates: BORDER_RATES }
              : x
          );
        }
        // v11: Border Mon & Wed 02:00–06:00 at Surfers City Gate Access, weekly from 14 Dec 2026
        if (version < 11 && Array.isArray(st.recurring) && !st.recurring.some((r) => r.id === BORDER_MON_WED.id)) {
          st.recurring = [...st.recurring, BORDER_MON_WED];
        }
        // v12: Pieris Pty Ltd added ($36.50/h)
        if (version < 12 && Array.isArray(st.employers) && !st.employers.some((e) => e.id === PIERIS_EMPLOYER.id)) {
          st.employers = [...st.employers, PIERIS_EMPLOYER];
        }
        return st as RosterState;
      },
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({
        employers: s.employers,
        shifts: s.shifts,
        recurring: s.recurring,
        skipped: s.skipped,
        weekNotes: s.weekNotes,
        tab: s.tab,
        theme: s.theme,
        reminders: s.reminders,
      }),
      merge: (persisted, current) => ({ ...current, ...(persisted as object), weekStart: startOfWeek(todayISO()) }),
    }
  )
);

/** Resolves the default rate for an employer + site combination */
export function resolveRate(employers: Employer[], employerId: string, siteName?: string, date?: ISODate): number {
  const emp = employers.find((e) => e.id === employerId);
  if (!emp) return 0;
  const site = emp.sites.find((s) => s.name === siteName);
  if (site?.rateOverride != null) return site.rateOverride;
  if (date && emp.weekendRate != null && isWeekend(date)) return emp.weekendRate;
  return emp.defaultRate;
}

/** Award rates for a new shift, unless the site has its own flat rate */
export function resolveRates(employers: Employer[], employerId: string, siteName?: string) {
  const emp = employers.find((e) => e.id === employerId);
  if (!emp?.penaltyRates) return undefined;
  const site = emp.sites.find((s) => s.name === siteName);
  return site?.rateOverride != null ? undefined : emp.penaltyRates;
}

/** Saturday or Sunday (by the shift's start date) */
export const isWeekend = (date: ISODate) => [0, 6].includes(new Date(date + "T00:00:00").getDay());

/** "$30/h" or "$30/h · $35 weekends" */
export const fmtRates = (e: Pick<Employer, "defaultRate" | "weekendRate">) =>
  `$${e.defaultRate.toFixed(2)}/h${e.weekendRate != null ? ` · $${e.weekendRate.toFixed(2)} weekends` : ""}`;
