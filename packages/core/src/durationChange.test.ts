import { describe, expect, it } from "vitest";
import { planDurationChange, planDurationsChange, OVERBOOK_ALLOWANCE_MIN } from "./durationChange";
import { orderByClinicalFlags } from "./caseHelpers";
import { scoreCases } from "./optimizer";
import { BenchmarkWeeks, PatientCase, ScoredCase } from "./types";
import { CascadeSlate } from "./slateCascade";

function c(id: string, weeks: BenchmarkWeeks, ttt: number, min: number, flags: PatientCase["flags"] = {}): ScoredCase {
  return scoreCases([
    { caseId: id, sourceKey: id, displayLabel: id, benchmarkWeeks: weeks, timeToTargetDays: ttt, estimatedDurationMin: min, surgeonId: "DR1", flags },
  ])[0];
}
const HIGH = (id: string, min: number) => c(id, 2, -20, min);
const LOW = (id: string, min: number) => c(id, 26, 100, min);
const slate = (dateISO: string, cases: ScoredCase[], locked = false): CascadeSlate => ({ dateISO, blockMinutes: 480, locked, cases });
const ids = (cases: ScoredCase[]) => cases.map((x) => x.caseId);
const run = (slates: CascadeSlate[], caseId: string, minutes: number, pinned: Record<string, boolean> = {}) =>
  planDurationChange({ slates, caseId, minutes, pinned, priorityMode: "urgency_then_ttt" });

describe("planDurationChange", () => {
  it("allows running up to 30 minutes over the block", () => {
    // 210 + 30 + 240 = 480; lengthening A to 240 makes 510 = block + 30.
    const plan = run([slate("2027-01-04", [HIGH("A", 210), LOW("B", 240)])], "A", 240);
    expect(OVERBOOK_ALLOWANCE_MIN).toBe(30);
    expect(plan.ok && plan.moves).toEqual([]);
  });

  it("moves the least urgent patient to the next slate with room", () => {
    const plan = run(
      [slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)]), slate("2027-01-11", [])],
      "A",
      300,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(ids(plan.slates[0])).toEqual(["A"]);
    expect(ids(plan.slates[1])).toEqual(["B"]);
    expect(plan.moves).toEqual([{ caseId: "B", displayLabel: "B", fromDateISO: "2027-01-04", toDateISO: "2027-01-11" }]);
    expect(plan.slates[0][0].estimatedDurationMin).toBe(300);
  });

  it("moves the edited case itself when it is the least urgent", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)])], "B", 300);
    expect(plan.ok && plan.moves).toEqual([{ caseId: "B", displayLabel: "B", fromDateISO: "2027-01-04", toDateISO: null }]);
  });

  it("sends a patient back to the waitlist when no other slate can take them", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)])], "A", 300);
    expect(plan.ok && plan.moves[0].toDateISO).toBeNull();
  });

  it("puts a displaced patient in place of the least urgent patient overall", () => {
    // Slate 1 is overbooked; MID M (the least urgent there) must leave. Slate
    // 2 is full, but holds LOW L, who ranks below M: L goes to the waitlist and
    // M takes the place, rather than M going to the waitlist.
    const MIDc = c("M", 12, 0, 210);
    const plan = run(
      [
        slate("2027-01-04", [HIGH("A", 210), MIDc]),
        slate("2027-01-11", [HIGH("D", 210), LOW("L", 210)]),
      ],
      "A",
      300,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(ids(plan.slates[0])).toEqual(["A"]);
    expect(ids(plan.slates[1]).sort()).toEqual(["D", "M"]);
    expect(plan.moves).toEqual([
      { caseId: "L", displayLabel: "L", fromDateISO: "2027-01-11", toDateISO: null },
      { caseId: "M", displayLabel: "M", fromDateISO: "2027-01-04", toDateISO: "2027-01-11" },
    ]);
  });

  it("chooses the least urgent patient across all slates, not the first slate", () => {
    const MIDc = c("M", 12, 0, 210);
    const plan = run(
      [
        slate("2027-01-04", [HIGH("A", 210), MIDc]),
        slate("2027-01-11", [HIGH("D", 210), c("N", 26, 20, 210)]),
        slate("2027-01-18", [HIGH("E", 210), LOW("L", 210)]),
      ],
      "A",
      300,
    );
    expect(plan.ok && plan.moves.map((m) => [m.caseId, m.toDateISO])).toEqual([
      ["L", null],
      ["M", "2027-01-18"],
    ]);
  });

  it("never takes the place of someone more urgent, locked, or placed by hand", () => {
    const MIDc = c("M", 12, 0, 210);
    const plan = run(
      [
        slate("2027-01-04", [HIGH("A", 210), MIDc]),
        slate("2027-01-11", [HIGH("D", 210), HIGH("E", 210)]),
        slate("2027-01-18", [HIGH("F", 210), LOW("L", 210)], true),
        slate("2027-01-25", [HIGH("G", 210), LOW("P", 210)]),
      ],
      "A",
      300,
      { P: true },
    );
    expect(plan.ok && plan.moves).toEqual([
      { caseId: "M", displayLabel: "M", fromDateISO: "2027-01-04", toDateISO: null },
    ]);
  });

  it("never changes a locked slate past its allowance", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)], true)], "A", 300);
    expect(plan).toEqual({ ok: false, reason: "locked", dateISO: "2027-01-04", limitMinutes: 510 });
  });

  it("does not move patients placed by hand, so the edited case moves instead", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)])], "A", 300, { B: true });
    expect(plan.ok && plan.moves.map((m) => m.caseId)).toEqual(["A"]);
  });

  it("refuses when only patients placed by hand could make room", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)])], "A", 300, { A: true, B: true });
    expect(plan.ok === false && plan.reason).toBe("pinned");
  });

  it("refuses a case longer than the block plus the allowance", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 60)])], "A", 520);
    expect(plan.ok === false && plan.reason).toBe("too_long");
  });

  it("leaves an unslated case alone", () => {
    const plan = run([slate("2027-01-04", [HIGH("A", 60)])], "Z", 400);
    expect(plan.ok && plan.moves).toEqual([]);
  });
});

describe("planDurationsChange (several lengths at once)", () => {
  it("rebalances every slate a default change overbooks", () => {
    const plan = planDurationsChange({
      slates: [
        slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)]),
        slate("2027-01-11", [HIGH("D", 210), LOW("E", 210)]),
        slate("2027-01-18", []),
      ],
      minutes: { A: 300, D: 300 },
      pinned: {},
      priorityMode: "urgency_then_ttt",
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.slates.map(ids)).toEqual([["A"], ["D"], ["B", "E"]]);
    expect(plan.moves.map((m) => [m.caseId, m.toDateISO])).toEqual([
      ["B", "2027-01-18"],
      ["E", "2027-01-18"],
    ]);
  });

  it("refuses when a locked slate would be overbooked", () => {
    const plan = planDurationsChange({
      slates: [slate("2027-01-04", [HIGH("A", 210), LOW("B", 210)], true)],
      minutes: { A: 300 },
      pinned: {},
      priorityMode: "urgency_then_ttt",
    });
    expect(plan.ok === false && plan.reason).toBe("locked");
  });
});

describe("orderByClinicalFlags", () => {
  it("puts diabetes first, then OSA, keeping the order within each group", () => {
    const order = orderByClinicalFlags([
      LOW("A", 60),
      c("B", 12, 0, 60, { osa: true }),
      LOW("C", 60),
      c("D", 26, 0, 60, { diabetes: true }),
      c("E", 2, 0, 60, { osa: true, diabetes: true }),
    ]);
    expect(ids(order)).toEqual(["D", "E", "B", "A", "C"]);
  });
});
