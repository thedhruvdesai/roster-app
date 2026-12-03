"use client";

import { addDays, fmtDayNum, fmtDow } from "./dates";
import { useRoster } from "./store";
import { toast } from "./toast";
import type { PaymentStatus } from "./types";
import { PAYMENT_STATUS_LABEL } from "./types";

/** Shift actions with feedback. Deleting always offers Undo. */
export function deleteShiftWithUndo(id: string) {
  const { shifts, deleteShift, restoreShift } = useRoster.getState();
  const shift = shifts.find((s) => s.id === id);
  if (!shift) return;
  deleteShift(id);
  toast(`Deleted ${fmtDow(shift.date)} ${fmtDayNum(shift.date)} shift`, {
    label: "Undo",
    run: () => restoreShift(shift),
  });
}

/** Copies a shift to another day (offset in days, e.g. -1 or +1) as a new scheduled shift, with Undo */
export function copyShiftToDay(id: string, offset: number) {
  const { shifts, duplicateShift, deleteShift } = useRoster.getState();
  const shift = shifts.find((s) => s.id === id);
  if (!shift) return null;
  const d = addDays(shift.date, offset);
  const clash = shifts.some((s) => s.date === d && s.start === shift.start && s.employerId === shift.employerId);
  const newId = duplicateShift(id, offset);
  if (newId)
    toast(`${clash ? "Copied (already had one at this time) " : "Copied"} to ${fmtDow(d)} ${fmtDayNum(d)}`, {
      label: "Undo",
      run: () => deleteShift(newId),
    });
  return newId;
}

export function duplicateShiftToNextDay(id: string) {
  copyShiftToDay(id, 1);
}

export function setStatusWithToast(ids: string[], status: PaymentStatus) {
  if (!ids.length) return;
  const { shifts, setShiftStatus } = useRoster.getState();
  const before = shifts.filter((s) => ids.includes(s.id)).map((s) => [s.id, s.status] as const);
  setShiftStatus(ids, status);
  const n = ids.length;
  toast(`${n} shift${n > 1 ? "s" : ""} marked ${PAYMENT_STATUS_LABEL[status].toLowerCase()}`, {
    label: "Undo",
    run: () => before.forEach(([id, st]) => useRoster.getState().setShiftStatus([id], st)),
  });
}
