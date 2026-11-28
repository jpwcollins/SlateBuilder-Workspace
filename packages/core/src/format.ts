// CSV serialization shared by both apps.
//
// These exports open in Excel on clinic machines, so every cell is guarded
// against CSV/formula injection: a value beginning with =, +, -, @, or a
// leading tab/carriage return is treated by spreadsheets as a live formula
// (e.g. "=cmd|...") unless neutralized. We prefix such values with a single
// quote so they import as plain text.
//
// The one exception is a plain negative number ("-28", "-2.5"): nothing but
// digits after the minus, so there is no formula in it, and guarding it would
// turn an overdue patient's time to target into text that won't sort or sum.

const FORMULA_TRIGGERS = ["=", "+", "-", "@", "\t", "\r"];
const PLAIN_NEGATIVE_NUMBER = /^-\d+(\.\d+)?$/;

/**
 * "Hysterectomy Total Laparoscopic" -> "Hysterectomy total laparoscopic".
 * Words that are not plain capitalised words keep their spelling: acronyms
 * (IUD, TVT) and mixed case (vNOTES, McCall).
 */
export function sentenceCase(text: string): string {
  let first = true;
  return text.replace(/[A-Za-z][A-Za-z']*/g, (word) => {
    const plain = /^[A-Z]?[a-z']*$/.test(word) && !(word.length > 1 && word === word.toUpperCase());
    const out = !plain ? word : first ? word[0].toUpperCase() + word.slice(1) : word.toLowerCase();
    first = false;
    return out;
  });
}

export function sanitizeCsvCell(value: string): string {
  if (PLAIN_NEGATIVE_NUMBER.test(value)) return value;
  if (value.length > 0 && FORMULA_TRIGGERS.includes(value[0])) {
    return `'${value}`;
  }
  return value;
}

export function csvEscape(value: string): string {
  const guarded = sanitizeCsvCell(value);
  if (guarded.includes(",") || guarded.includes('"') || guarded.includes("\n")) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

export function serializeCsv(rows: string[][]): string {
  return ["sep=,", ...rows.map((row) => row.map((cell) => csvEscape(cell)).join(","))].join("\n");
}
