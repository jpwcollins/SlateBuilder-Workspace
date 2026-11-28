// What changing case lengths does to the slates.
//
// A slate may run up to 30 minutes past its block (OVERBOOK_ALLOWANCE_MIN),
// enough to absorb a case that runs a little long. Whenever case lengths go up
// (one case edited, a default length changed, manual lengths reset), any
// slate that ends up further over than that is brought back within it:
//
//   1. Its least urgent patients come off until it is within the allowance
//      (the edited case included, if it is the least urgent). Someone has to
//      leave that slate, so this step is local to it.
//   2. Each patient taken off, most urgent first, goes to the earliest other
//      unlocked slate with room. Failing that, they take the place of the
//      least urgent patient overall who ranks below them, on an unlocked slate
//      where that swap fits; that patient goes back to the waitlist. Only if
//      nobody qualifies does the patient taken off go to the waitlist.
//
// Locked slates are never changed, so a change that would overbook one is
// refused; so is one where only patients placed by hand could make room.

import { isAvailableOnDate } from "./date";
import { caseFitsInSlate, sortForWaitlist } from "./caseHelpers";
import { MAX_CASES_PER_SLATE, TURNAROUND_MINUTES } from "./optimizer";
import { CascadeMove, CascadeSlate } from "./slateCascade";
import { PriorityMode, ScoredCase } from "./types";

/** How far past its block a slate may run when case lengths are changed. */
export const OVERBOOK_ALLOWANCE_MIN = 30;

export type DurationChangeRefusal = {
  ok: false;
  /**
   * locked: a locked slate would run over its allowance;
   * too_long: one case alone runs over a block plus the allowance;
   * pinned: only cases placed by hand could make room.
   */
  reason: "locked" | "too_long" | "pinned";
  /** The slate concerned. */
  dateISO: string;
  limitMinutes: number;
};

export type DurationChangePlan =
  | { ok: true; slates: ScoredCase[][]; moves: CascadeMove[] }
  | DurationChangeRefusal;

const occupied = (cases: ScoredCase[]) =>
  cases.reduce((sum, c) => sum + c.estimatedDurationMin, 0) +
  TURNAROUND_MINUTES * Math.max(0, cases.length - 1);

const surgical = (cases: ScoredCase[]) => cases.reduce((sum, c) => sum + c.estimatedDurationMin, 0);

const availableOn = (item: ScoredCase, dateISO: string) =>
  !dateISO || isAvailableOnDate(item.unavailableUntil, new Date(`${dateISO}T00:00:00`));

/**
 * Applies new lengths (case id → minutes) and brings every slate back within
 * its allowance as described above. Cases not on a slate just take the new
 * length.
 */
export function planDurationsChange(input: {
  slates: CascadeSlate[];
  minutes: Record<string, number>;
  /** Case ids a person placed on their current date by hand. */
  pinned: Record<string, boolean>;
  priorityMode: PriorityMode;
}): DurationChangePlan {
  const { pinned, priorityMode } = input;
  const slates = input.slates.map((s) => ({
    ...s,
    cases: s.cases.map((c) =>
      input.minutes[c.caseId] !== undefined ? { ...c, estimatedDurationMin: input.minutes[c.caseId] } : c,
    ),
  }));
  const limitOf = (s: CascadeSlate) => s.blockMinutes + OVERBOOK_ALLOWANCE_MIN;
  const ranks = new Map<string, number>();
  sortForWaitlist(slates.flatMap((s) => s.cases), priorityMode).forEach((c, i) => ranks.set(c.caseId, i));
  // Lower index = more urgent.
  const rank = (c: ScoredCase) => ranks.get(c.caseId) ?? Number.MAX_SAFE_INTEGER;

  // Step 1: overbooked slates give up their least urgent patients.
  const displaced: { item: ScoredCase; from: number }[] = [];
  for (let i = 0; i < slates.length; i += 1) {
    const s = slates[i];
    const limit = limitOf(s);
    if (occupied(s.cases) <= limit) continue;
    const tooLong = s.cases.find((c) => c.estimatedDurationMin > limit);
    if (tooLong) return { ok: false, reason: "too_long", dateISO: s.dateISO, limitMinutes: limit };
    if (s.locked) return { ok: false, reason: "locked", dateISO: s.dateISO, limitMinutes: limit };
    const lowestFirst = [...s.cases].sort((a, b) => rank(b) - rank(a)).filter((c) => !pinned[c.caseId]);
    let kept = [...s.cases];
    const out: ScoredCase[] = [];
    for (const c of lowestFirst) {
      if (occupied(kept) <= limit) break;
      kept = kept.filter((k) => k.caseId !== c.caseId);
      out.push(c);
    }
    if (occupied(kept) > limit) {
      return { ok: false, reason: "pinned", dateISO: s.dateISO, limitMinutes: limit };
    }
    // Put back, most urgent first, any taken out that fit again.
    const stillOut: ScoredCase[] = [];
    for (const c of [...out].sort((a, b) => rank(a) - rank(b))) {
      if (kept.length < MAX_CASES_PER_SLATE && occupied([...kept, c]) <= limit) kept.push(c);
      else stillOut.push(c);
    }
    s.cases = s.cases.filter((c) => kept.some((k) => k.caseId === c.caseId));
    stillOut.forEach((item) => displaced.push({ item, from: i }));
  }

  // Step 2: place each displaced patient, most urgent first.
  const moves = new Map<string, CascadeMove>();
  const record = (item: ScoredCase, fromDateISO: string, toDateISO: string | null) => {
    const original = moves.get(item.caseId)?.fromDateISO ?? fromDateISO;
    if (original === toDateISO) moves.delete(item.caseId);
    else moves.set(item.caseId, { caseId: item.caseId, displayLabel: item.displayLabel, fromDateISO: original, toDateISO });
  };
  const fits = (cases: ScoredCase[], c: ScoredCase, blockMinutes: number) =>
    caseFitsInSlate(surgical(cases), cases.length, c.estimatedDurationMin, blockMinutes);

  for (const { item, from } of displaced.sort((a, b) => rank(a.item) - rank(b.item))) {
    const open = (j: number) => j !== from && !slates[j].locked && availableOn(item, slates[j].dateISO);
    // a) the earliest slate with free room
    const free = slates.findIndex((s, j) => open(j) && fits(s.cases, item, s.blockMinutes));
    if (free !== -1) {
      slates[free].cases = [...slates[free].cases, item];
      record(item, slates[from].dateISO, slates[free].dateISO);
      continue;
    }
    // b) in place of the least urgent patient overall who ranks below them
    const candidates = slates
      .flatMap((s, j) => (open(j) ? s.cases.map((c) => ({ c, j })) : []))
      .filter(({ c }) => !pinned[c.caseId] && rank(c) > rank(item))
      .sort((a, b) => rank(b.c) - rank(a.c));
    const swap = candidates.find(({ c, j }) =>
      fits(slates[j].cases.filter((x) => x.caseId !== c.caseId), item, slates[j].blockMinutes),
    );
    if (swap) {
      const s = slates[swap.j];
      s.cases = [...s.cases.filter((x) => x.caseId !== swap.c.caseId), item];
      record(swap.c, s.dateISO, null);
      record(item, slates[from].dateISO, s.dateISO);
      continue;
    }
    // c) the waitlist
    record(item, slates[from].dateISO, null);
  }

  return { ok: true, slates: slates.map((s) => s.cases), moves: [...moves.values()] };
}

/** One case's length changed; see planDurationsChange. */
export function planDurationChange(input: {
  slates: CascadeSlate[];
  caseId: string;
  minutes: number;
  pinned: Record<string, boolean>;
  priorityMode: PriorityMode;
}): DurationChangePlan {
  return planDurationsChange({
    slates: input.slates,
    minutes: { [input.caseId]: input.minutes },
    pinned: input.pinned,
    priorityMode: input.priorityMode,
  });
}
