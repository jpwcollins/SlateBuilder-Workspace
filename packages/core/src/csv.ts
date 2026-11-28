import { classifyProcedure, isProcedureNotPerformed, minutesForCategory, STANDARD_DURATIONS } from "./procedureCategory";
import {
  BenchmarkWeeks,
  ClinicalFlags,
  PatientCase,
  clinicalFlagDefinitions,
} from "./types";

const headerAliases: Record<string, string> = {
  source_key: "source_key",
  sourcekey: "source_key",
  patient_key: "source_key",
  patient_identifier: "source_key",
  // Raw hospital exports name their columns PAT_NAME1 / PHN; map them so a
  // CSV saved straight from the hospital file shows patient names and keeps
  // a stable per-patient identity, exactly like the XLSX upload path.
  pat_name1: "source_key",
  patient_ref: "patient_ref",
  phn: "patient_ref",
  benchmark: "benchmark",
  benchmark_weeks: "benchmark",
  benchmark_time: "benchmark",
  target_time: "target_time",
  time_to_target: "time_to_target_days",
  time_to_target_days: "time_to_target_days",
  ttt_days: "time_to_target_days",
  // Hospital waitlist exports always express TIME_WAITING in weeks, so a bare
  // "time_waiting" header must be read as weeks. (It was previously aliased to
  // days, which silently deflated every wait by 7x when the same export was
  // uploaded as CSV instead of XLSX.) Days must be requested explicitly.
  time_waiting: "time_waiting_weeks",
  time_waiting_days: "time_waiting_days",
  time_waiting_weeks: "time_waiting_weeks",
  target_time_weeks: "target_time_weeks",
  target_time_week: "target_time_weeks",
  target_weeks: "target_time_weeks",
  elos: "elos",
  estimated_duration_min: "estimated_duration_min",
  duration_min: "estimated_duration_min",
  est_duration_min: "estimated_duration_min",
  unavailable_until: "unavailableUntil",
  patient_unavailable_until: "unavailableUntil",
  surgeon_id: "surgeon_id",
  surgeon: "surgeon_id",
  surgeon_desc: "procedure_name",
  // Older hospital exports carried the procedure inside the DIAGNOSIS column
  // (e.g. "Fibroids - Total Hysterectomy"). Current ones put a BC diagnosis
  // code there (e.g. "50RMMB") and the procedure in SURG_DESC. DIAGNOSIS is
  // therefore read separately and used for the procedure only when there is
  // no procedure column, so a code never overwrites the real procedure.
  diagnosis: "diagnosis_desc",
  surg_desc: "procedure_name",
  proc_code: "procedure_code",
  proc_desc: "procedure_name",
  procedure: "procedure_name",
  procedure_name: "procedure_name",
  procedure_desc: "procedure_name",
  surg_desc_name: "procedure_name",
  osa: "osa",
  diabetes: "diabetes",
  out_of_town: "outOfTown",
  outoftown: "outOfTown",
  high_bmi: "highBmi",
  highbmi: "highBmi",
  chronic_pain: "chronicPain",
  chronicpain: "chronicPain",
  special_assist: "specialAssist",
  specialassist: "specialAssist",
  request_queue: "request_queue",
};

/**
 * Whether a REQUEST_QUEUE value is the procedural sedation (PS) waitlist,
 * e.g. "SN - BCW Surgery Waitlist - PS". That is a separate list from the OR
 * waitlist ("... - GA"), so its patients do not belong on these slates.
 */
export function isProceduralSedationQueue(queue: string | undefined): boolean {
  if (!queue) return false;
  return /(^|[\s-])PS\s*$/i.test(queue.trim()) || /procedural\s+sedation/i.test(queue);
}

/** Why a row in the uploaded file did not become a patient on screen. */
export type SkipReason =
  /** On the procedural sedation waitlist, not the OR waitlist: left out on purpose. */
  | "procedural-sedation"
  /** Marked "Procedure Not Performed": not a case to plan, left out on purpose. */
  | "procedure-not-performed"
  | "no-wait-information"
  | "unrecognized-benchmark"
  | "missing-time-or-duration";

/**
 * A row that carried data but produced no patient.
 *
 * Recorded for every such row, so the app can account for the whole file:
 * a patient who silently fails to appear on a surgical waitlist is the most
 * consequential thing this parser can do, and "43 rows read, 41 patients
 * loaded" is only checkable if the difference is enumerable.
 */
export type SkippedRow = {
  /** 1-based line number, matching the row number a spreadsheet would show. */
  row: number;
  reason: SkipReason;
  /** Whatever identified the patient on that row, if anything did. */
  sourceKey?: string;
  /** The offending value, where naming it helps (e.g. a bad benchmark). */
  offendingValue?: string;
};

export type ParseResult = {
  cases: PatientCase[];
  warnings: string[];
  /** Rows carrying data, excluding the header and blank lines. */
  rowsRead: number;
  /** Data rows that produced no patient, with the reason for each. */
  skipped: SkippedRow[];
};

export function parseCsv(text: string): ParseResult {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return { cases: [], warnings: ["CSV is empty."], rowsRead: 0, skipped: [] };
  }

  const header = splitCsvLine(lines[0]).map((h) => normalizeHeader(h));
  const normalized = header.map((h) => headerAliases[h] ?? h);

  const warnings: string[] = [];
  const cases: PatientCase[] = [];
  const skipped: SkippedRow[] = [];
  let rowsRead = 0;
  let caseSeq = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const row = splitCsvLine(lines[i]);
    if (row.length === 0) continue;

    const record: Record<string, string> = {};
    for (let c = 0; c < normalized.length; c += 1) {
      record[normalized[c]] = (row[c] ?? "").trim();
    }
    if (Object.values(record).every((value) => value === "")) {
      continue;
    }
    rowsRead += 1;

    const rawId = record["source_key"] || record["case_num"] || `Row ${i + 1}`;
    // displayLabel may contain PHI (a name/PHN); it is shown on screen but kept
    // out of React keys, the optimizer, and default exports. caseId (assigned
    // below) is the opaque, non-identifying handle used everywhere internally.
    // It is the name as the file gives it (e.g. "SMITH, ALEX").
    const displayLabel = rawId;
    // sourceKey is the raw value exactly as it appeared in the uploaded file
    // (see the PatientCase.sourceKey docstring).
    const sourceKey = rawId;
    if (isProceduralSedationQueue(record["request_queue"])) {
      skipped.push({ row: i + 1, reason: "procedural-sedation", sourceKey });
      continue;
    }
    if (isProcedureNotPerformed(record["procedure_name"] || record["diagnosis_desc"])) {
      skipped.push({ row: i + 1, reason: "procedure-not-performed", sourceKey });
      continue;
    }
    const benchmarkRaw =
      record["benchmark"] || record["target_time_weeks"] || record["target_time"];
    if (!benchmarkRaw && !record["time_to_target_days"] && !record["time_waiting_days"] && !record["time_waiting_weeks"]) {
      // This row has content but nothing to place it in time. It used to
      // vanish without a trace; a patient dropping off a surgical waitlist
      // unannounced is the worst failure this parser has, so it is recorded.
      skipped.push({ row: i + 1, reason: "no-wait-information", sourceKey });
      continue;
    }
    const benchmarkWeeks = parseBenchmarkWeeks(benchmarkRaw);
    if (!benchmarkWeeks) {
      skipped.push({
        row: i + 1,
        reason: "unrecognized-benchmark",
        sourceKey,
        offendingValue: benchmarkRaw,
      });
      continue;
    }

    const timeToTargetDaysRaw = toNumber(record["time_to_target_days"]);
    const timeWaitingDays = toNumber(record["time_waiting_days"]);
    const timeWaitingWeeks = toNumber(record["time_waiting_weeks"]);
    const targetWeeksRaw = record["target_time_weeks"] || record["target_time"];
    const targetWeeks = Number.isFinite(toNumber(targetWeeksRaw))
      ? toNumber(targetWeeksRaw)
      : Number.NaN;
    // Prefer an explicit target time over the urgency benchmark when both are
    // present, so a row whose target differs from its benchmark class is scored
    // against its real target.
    const targetWeeksForTtt = Number.isFinite(targetWeeks) ? targetWeeks : benchmarkWeeks;
    // Priority ladder (first available wins):
    //   1. explicit time_to_target_days
    //   2. target*7 - time_waiting_days
    //   3. target*7 - time_waiting_weeks*7
    let timeToTargetDays: number;
    if (Number.isFinite(timeToTargetDaysRaw)) {
      timeToTargetDays = timeToTargetDaysRaw;
    } else if (Number.isFinite(timeWaitingDays)) {
      timeToTargetDays = targetWeeksForTtt * 7 - timeWaitingDays;
    } else if (Number.isFinite(timeWaitingWeeks)) {
      timeToTargetDays = targetWeeksForTtt * 7 - timeWaitingWeeks * 7;
    } else {
      timeToTargetDays = Number.NaN;
    }
    const roundedTimeToTargetDays = Number.isFinite(timeToTargetDays)
      ? Math.round(timeToTargetDays)
      : timeToTargetDays;

    const procedureName = record["procedure_name"] || record["diagnosis_desc"] || "";
    let estimatedDurationMin = toNumber(record["estimated_duration_min"]);
    if (!Number.isFinite(estimatedDurationMin)) {
      estimatedDurationMin = inferDurationFromProcedure(procedureName);
      if (!Number.isFinite(estimatedDurationMin)) {
        estimatedDurationMin = 90; // "other" default
      }
    }

    const surgeonId = record["surgeon_id"] || "UNKNOWN";
    const elos = toNumber(record["elos"]);
    const inpatient = Number.isFinite(elos) ? elos >= 1 : false;
    const unavailableUntil = record["unavailableUntil"] || "";

    if (!Number.isFinite(roundedTimeToTargetDays) || !Number.isFinite(estimatedDurationMin)) {
      skipped.push({ row: i + 1, reason: "missing-time-or-duration", sourceKey });
      continue;
    }

    const flags: ClinicalFlags = {};
    for (const [key, value] of Object.entries(record)) {
      if (clinicalFlagDefinitions.some((flag) => flag.key === key)) {
        flags[key] = parseBoolean(value);
      }
    }

    const patientRef = record["patient_ref"] || undefined;
    caseSeq += 1;
    cases.push({
      caseId: `C-${String(caseSeq).padStart(3, "0")}`,
      sourceKey,
      displayLabel,
      patientRef,
      benchmarkWeeks,
      timeToTargetDays: roundedTimeToTargetDays,
      estimatedDurationMin,
      surgeonId,
      procedureName,
      inpatient,
      unavailableUntil: unavailableUntil || undefined,
      flags,
    });
  }

  if (!normalized.includes("source_key") && !normalized.includes("case_num")) {
    warnings.push("No source_key or case_num column found; generated row-based keys.");
  }

  // PS and Procedure Not Performed rows are left out on purpose, and the
  // import check after loading already names them (see importCheck.ts);
  // listing them here as well would repeat it. Only rows that failed to load
  // for another reason are warnings.
  warnings.push(...describeSkippedRows(skipped.filter((row) => !LEFT_OUT_ON_PURPOSE.has(row.reason))));

  return { cases, warnings, rowsRead, skipped };
}

const LEFT_OUT_ON_PURPOSE = new Set<SkipReason>(["procedural-sedation", "procedure-not-performed"]);

/** How many individual skipped rows to name before summarizing the rest. */
const MAX_ROW_WARNINGS = 8;

function skipReasonText(skip: SkippedRow): string {
  switch (skip.reason) {
    case "procedural-sedation":
      return "procedural sedation (PS) case, left out: not on the OR waitlist.";
    case "procedure-not-performed":
      return "marked Procedure Not Performed, left out.";
    case "no-wait-information":
      return "no target time or waiting time.";
    case "unrecognized-benchmark":
      // A blank target is a missing column or a missing value, not a value
      // the app failed to understand; saying so points at the right fix.
      return skip.offendingValue
        ? `target time '${skip.offendingValue}' not recognised.`
        : "no target time given.";
    case "missing-time-or-duration":
      return "missing time-to-target or duration.";
  }
}

/**
 * One bullet per skipped row, up to a limit, then a count.
 *
 * The limit matters: a file missing its benchmark column skips every row, and
 * an eight-hundred-bullet list is read as a broken app rather than as a list
 * of eight hundred missing patients. The full record stays in `skipped`.
 */
function describeSkippedRows(skipped: SkippedRow[]): string[] {
  if (skipped.length === 0) return [];
  const named = skipped
    .slice(0, MAX_ROW_WARNINGS)
    .map((skip) => `Row ${skip.row}: ${skipReasonText(skip)}`);
  const remaining = skipped.length - named.length;
  if (remaining > 0) {
    named.push(`...and ${remaining} more row${remaining === 1 ? "" : "s"} skipped.`);
  }
  return named;
}

export function getCsvTemplate(): string {
  return [
    "source_key,benchmark,time_to_target_days,estimated_duration_min,unavailable_until,surgeon_id,procedure_name,osa,diabetes,out_of_town,high_bmi,chronic_pain,special_assist",
    "A123,2w,10,90,2026-04-15,DR001,Laparoscopic Myomectomy,yes,no,no,yes,no,no",
    "B456,6w,-4,120,,DR001,Hysteroscopy,no,yes,yes,no,yes,yes",
  ].join("\n");
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

function normalizeHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

function parseBenchmarkWeeks(value: string | undefined): BenchmarkWeeks | null {
  if (!value) return null;
  const normalized = value.toLowerCase().replace(/\s+/g, "");
  const match = normalized.match(/[0-9]+(?:\.[0-9]+)?/);
  if (!match) return null;
  let weeks = Number(match[0]);
  const hasDaysUnit = /day|days|d$/.test(normalized);
  if (hasDaysUnit || weeks > 26) {
    weeks = weeks / 7;
  }
  // A value more than double the longest real benchmark class (26w) is almost
  // certainly not a benchmark at all (e.g. a PHN or stray number that landed
  // in the wrong CSV column). Snapping it to the nearest class would silently
  // assign a plausible-looking but wrong urgency; treat it as unrecognized so
  // the caller warns and skips the row instead.
  if (!Number.isFinite(weeks) || weeks > 52) return null;
  const allowed: BenchmarkWeeks[] = [2, 4, 6, 12, 26];
  const nearest = allowed.reduce((best, current) =>
    Math.abs(current - weeks) < Math.abs(best - weeks) ? current : best
  );
  return nearest;
}

function toNumber(value: string | undefined): number {
  if (!value) return Number.NaN;
  const cleaned = value.replace(/[^0-9.-]/g, "");
  return Number(cleaned);
}

function parseBoolean(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.toLowerCase().trim();
  return ["1", "true", "yes", "y"].includes(normalized);
}

function inferDurationFromProcedure(name: string): number {
  return minutesForCategory(classifyProcedure(name).category, STANDARD_DURATIONS);
}
