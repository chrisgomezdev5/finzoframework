import type { Database } from "./index.js";

export interface ActivityCursor {
  effectiveDate: string;
  entryId: string;
  lineNo: number;
}

export type ActivityOptions = (
  | { from: string; through: string }
  | { fiscalYear: string; period: number }
) & { limit?: number; cursor?: ActivityCursor };

const reportSql = `
with bounds as (
  select $3::date as lo, $4::date as hi where $3 is not null
  union all
  select starts_on, ends_on from finzo.fiscal_periods
  where book_id=$1 and year_label=$5 and period_no=$6
), ledger as (
  select v.*, b.lo from finzo.activity v cross join bounds b
  where v.book_id=$1 and v.account_id=$2 and v.effective_date<=b.hi
), totals as (
  select coalesce(sum(debit-credit) filter (where effective_date<lo),0) as opening,
    coalesce(sum(debit) filter (where effective_date>=lo),0) as debits,
    coalesce(sum(credit) filter (where effective_date>=lo),0) as credits
  from ledger
), movements as (
  select l.*, t.opening + sum(debit-credit) over (
    order by effective_date,entry_id,line_no rows unbounded preceding) as running
  from ledger l cross join totals t where effective_date>=lo
), page as (
  select * from movements where $7::date is null
    or (effective_date,entry_id,line_no)>($7::date,$8::bigint,$9::bigint)
  order by effective_date,entry_id,line_no limit $10
)
select a.code, a.is_summary, b.lo::text, b.hi::text,
  t.opening::text, t.debits::text, t.credits::text,
  p.entry_id::text, p.line_no, p.effective_date::text, p.source,
  p.debit::text, p.credit::text, p.running::text
from finzo.accounts a cross join bounds b cross join totals t left join page p on true
where a.book_id=$1 and a.id=$2 order by p.effective_date,p.entry_id,p.line_no`;

function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export async function accountActivity(db: Database, bookId: string, accountId: string, options: ActivityOptions) {
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Expected a page size of 1 to 500");
  const range = "from" in options ? options : null;
  const fiscal = "fiscalYear" in options ? options : null;
  if (range && (!validDate(range.from) || !validDate(range.through) || range.from > range.through))
    throw new Error("Expected an inclusive YYYY-MM-DD date range");
  if ((!range && !fiscal) || (range && fiscal) || (fiscal && (!fiscal.fiscalYear || !Number.isInteger(fiscal.period) || fiscal.period < 1)))
    throw new Error("Specify one date range or fiscal period");
  const cursor = options.cursor;
  if (cursor && (!validDate(cursor.effectiveDate) || !/^[1-9]\d*$/.test(cursor.entryId) ||
      !Number.isSafeInteger(cursor.lineNo) || cursor.lineNo < 1)) throw new Error("Invalid activity cursor");
  const { rows } = await db.query(reportSql, [bookId, accountId, range?.from ?? null, range?.through ?? null,
    fiscal?.fiscalYear ?? null, fiscal?.period ?? null, cursor?.effectiveDate ?? null, cursor?.entryId ?? null,
    cursor?.lineNo ?? null, limit + 1]);
  const header = rows[0];
  if (!header) throw new Error("Account or fiscal period unavailable in this book");
  if (header.is_summary) throw new Error("Account activity requires a posting account");
  const openingMinor = BigInt(String(header.opening));
  const debitMinor = BigInt(String(header.debits));
  const creditMinor = BigInt(String(header.credits));
  const lines = rows.slice(0, limit).filter(row => row.entry_id != null).map(row => ({
    effectiveDate: String(row.effective_date), entryId: String(row.entry_id), lineNo: Number(row.line_no),
    source: String(row.source), debitMinor: BigInt(String(row.debit)), creditMinor: BigInt(String(row.credit)),
    runningMinor: BigInt(String(row.running)),
  }));
  let nextCursor: ActivityCursor | null = null;
  if (rows.length > limit) {
    const { effectiveDate, entryId, lineNo } = lines[lines.length - 1];
    nextCursor = { effectiveDate, entryId, lineNo };
  }
  return { accountId, code: String(header.code), from: String(header.lo), through: String(header.hi),
    openingMinor, debitMinor, creditMinor, endingMinor: openingMinor + debitMinor - creditMinor, lines, nextCursor };
}
