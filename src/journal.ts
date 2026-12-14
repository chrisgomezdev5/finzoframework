import type { Database } from "./index.js";

const headerColumns = `e.id::text as entry_id, e.book_id, e.request_key, e.payload->>'source' as source,
    e.payload->>'actor' as actor, e.effective_date::text, e.recorded_at::text,
    e.reverses_entry_id::text, reversal.id::text as reversed_by_entry_id, e.reversal_reason`;

const journalFrom = `from finzo.entries e
  left join finzo.entries reversal on reversal.book_id=e.book_id and reversal.reverses_entry_id=e.id`;

function header(row: Record<string, unknown>) {
  return {
    entryId: String(row.entry_id), bookId: String(row.book_id), requestKey: String(row.request_key),
    source: String(row.source), actor: String(row.actor), effectiveDate: String(row.effective_date),
    recordedAt: String(row.recorded_at),
    reversesEntryId: row.reverses_entry_id == null ? null : String(row.reverses_entry_id),
    reversedByEntryId: row.reversed_by_entry_id == null ? null : String(row.reversed_by_entry_id),
    reversalReason: row.reversal_reason == null ? null : String(row.reversal_reason),
  };
}

/** Exact source lookup. Entries sharing a document are ordered by effective date and numeric entry ID. */
export async function entriesForSource(db: Database, bookId: string, source: string) {
  const { rows } = await db.query(`select ${headerColumns} ${journalFrom}
    where e.book_id=$1 and e.payload->>'source'=$2 order by e.effective_date,e.id`, [bookId, source]);
  return rows.map(header);
}

export async function entry(db: Database, bookId: string, entryId: string) {
  const { rows } = await db.query(`
    select ${headerColumns}, a.id as account_id, a.code as current_code, l.item->>'account' as submitted_code,
      l.n, l.item->>'side' as side, l.item->>'amount' as amount
    ${journalFrom}
    cross join lateral jsonb_array_elements(e.payload->'lines') with ordinality l(item,n)
    join finzo.entry_accounts ea on ea.book_id=e.book_id and ea.entry_id=e.id and ea.line_no=l.n
    join finzo.accounts a on a.book_id=ea.book_id and a.id=ea.account_id
    where e.book_id=$1 and e.id=$2::bigint
    order by l.n`, [bookId, entryId]);
  if (!rows.length) return null;
  return { ...header(rows[0]), lines: rows.map(row => ({
    lineNo: Number(row.n), accountId: String(row.account_id), submittedCode: String(row.submitted_code),
    currentCode: String(row.current_code), side: row.side as "debit" | "credit", amountMinor: BigInt(String(row.amount)),
  })) };
}
