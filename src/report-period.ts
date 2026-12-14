export type ReportPeriod = { from: string; through: string } | { fiscalYear: string; period: number };

export function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function periodParameters(options: ReportPeriod) {
  const range = "from" in options ? options : null;
  const fiscal = "fiscalYear" in options ? options : null;
  if (range && (!validDate(range.from) || !validDate(range.through) || range.from > range.through))
    throw new Error("Expected an inclusive YYYY-MM-DD date range");
  if ((!range && !fiscal) || (range && fiscal) || (fiscal && (!fiscal.fiscalYear || !Number.isInteger(fiscal.period) || fiscal.period < 1)))
    throw new Error("Specify one date range or fiscal period");
  return [range?.from ?? null, range?.through ?? null, fiscal?.fiscalYear ?? null, fiscal?.period ?? null];
}
