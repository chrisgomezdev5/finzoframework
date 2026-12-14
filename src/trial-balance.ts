import type { Database } from "./index.js";
import { periodParameters, type ReportPeriod } from "./report-period.js";

export type TrialBalanceOptions = ReportPeriod & { includeZero?: boolean };

const sql = `
with bounds as (
  select $2::date as lo, $3::date as hi where $2 is not null
  union all
  select starts_on, ends_on from finzo.fiscal_periods
  where book_id=$1 and year_label=$4 and period_no=$5
), movement as (
  select v.account_id,
    sum(v.debit-v.credit) filter (where v.effective_date<b.lo) as opening,
    sum(v.debit) filter (where v.effective_date>=b.lo) as debit,
    sum(v.credit) filter (where v.effective_date>=b.lo) as credit
  from finzo.activity v cross join bounds b
  where v.book_id=$1 and v.effective_date<=b.hi group by v.account_id
), accounts as (
  select a.id,a.code,coalesce(m.opening,0) as opening,
    coalesce(m.debit,0) as debit,coalesce(m.credit,0) as credit
  from finzo.accounts a left join movement m on a.id=m.account_id
  where a.book_id=$1 and not a.is_summary
)
select b.currency,b.minor_scale,r.lo::text,r.hi::text,a.id,a.code,
  a.opening::text,a.debit::text,a.credit::text
from finzo.books b cross join bounds r left join accounts a
  on ($6::boolean or a.opening<>0 or a.debit<>0 or a.credit<>0)
where b.id=$1 order by a.code`;

export async function trialBalanceForPeriod(db: Database, bookId: string, options: TrialBalanceOptions) {
  const result = await db.query(sql, [bookId, ...periodParameters(options), options.includeZero ?? false]);
  const header = result.rows[0];
  if (!header) throw new Error("Book or fiscal period unavailable");
  const totals = { openingMinor: 0n, debitMinor: 0n, creditMinor: 0n, endingDebitMinor: 0n, endingCreditMinor: 0n };
  const rows = result.rows.filter(row => row.id != null).map(row => {
    const openingMinor = BigInt(String(row.opening));
    const debitMinor = BigInt(String(row.debit));
    const creditMinor = BigInt(String(row.credit));
    const ending = openingMinor + debitMinor - creditMinor;
    const endingDebitMinor = ending > 0n ? ending : 0n;
    const endingCreditMinor = ending < 0n ? -ending : 0n;
    totals.openingMinor += openingMinor;
    totals.debitMinor += debitMinor;
    totals.creditMinor += creditMinor;
    totals.endingDebitMinor += endingDebitMinor;
    totals.endingCreditMinor += endingCreditMinor;
    return { accountId: String(row.id), code: String(row.code), openingMinor, debitMinor, creditMinor,
      endingDebitMinor, endingCreditMinor };
  });
  return { bookId, currency: String(header.currency), minorScale: Number(header.minor_scale),
    from: String(header.lo), through: String(header.hi), rows, totals };
}
