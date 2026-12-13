export type JournalLine = {
  account: string;
  side: "debit" | "credit";
  amountMinor: bigint;
};

export type Entry = {
  bookId: string;
  key: string;
  source: string;
  actor: string;
  effectiveDate: string;
  lines: readonly JournalLine[];
};

// A pg Pool or PoolClient can satisfy this contract. Pass a checked-out client
// to participate in the caller's transaction.
export interface Database {
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export function invoiceIssued(amountMinor: bigint): JournalLine[] {
  return [
    { account: "accounts_receivable", side: "debit", amountMinor },
    { account: "service_revenue", side: "credit", amountMinor },
  ];
}

export function prepareEntry(entry: Entry) {
  for (const field of [entry.bookId, entry.key, entry.source, entry.actor]) {
    if (!field?.trim()) throw new Error("Posting identifiers must be nonempty");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.effectiveDate)) throw new Error("Expected YYYY-MM-DD");
  let net = 0n;
  const lines = entry.lines.map(({ account, side, amountMinor }) => {
    if (!account.trim() || !["debit", "credit"].includes(side)) throw new Error("Invalid journal line");
    if (typeof amountMinor !== "bigint" || amountMinor <= 0n) throw new Error("Expected positive minor units");
    net += side === "debit" ? amountMinor : -amountMinor;
    return { account, side, amount: amountMinor.toString() };
  });
  if (lines.length < 2 || net !== 0n) throw new Error("Entry must balance");
  return { source: entry.source, actor: entry.actor, date: entry.effectiveDate, lines };
}

export async function post(db: Database, entry: Entry): Promise<string> {
  const payload = prepareEntry(entry);
  const result = await db.query("select finzo.post($1, $2, $3::jsonb)::text as id",
    [entry.bookId, entry.key, JSON.stringify(payload)]);
  return String(result.rows[0].id);
}

export async function trialBalance(db: Database, bookId: string, asOf: string) {
  const result = await db.query(
    `select account, sum(debit - credit)::text as net_minor
     from finzo.activity where book_id = $1 and effective_date <= $2::date
     group by account order by account`, [bookId, asOf]);
  return result.rows.map(row => ({ account: String(row.account), netMinor: BigInt(String(row.net_minor)) }));
}
