import { entry, entriesForSource } from "./journal.js";
export { entry, entriesForSource } from "./journal.js";
import { trialBalanceForPeriod, type TrialBalanceOptions } from "./trial-balance.js";
export { trialBalanceForPeriod, type TrialBalanceOptions } from "./trial-balance.js";
import { accountActivity, type ActivityOptions } from "./activity.js";
export { accountActivity, type ActivityOptions, type ActivityCursor } from "./activity.js";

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

export type Identity = { tenantId: string; principalId: string };
export type BookScope = Identity & { bookId: string };
export interface Pool {
  connect(): Promise<Database & { release(error?: boolean): void }>;
}

// Use only on a checked-out client inside an open transaction. Identity lasts
// until commit or rollback, allowing host writes and ledger writes to be atomic.
export async function setTransactionIdentity(client: Database, identity: Identity) {
  if (!identity.tenantId.trim() || !identity.principalId.trim()) throw new Error("Missing identity");
  await client.query(
    "select set_config('finzo.tenant', $1, true), set_config('finzo.principal', $2, true)",
    [identity.tenantId, identity.principalId]);
}

export interface ReversalRequest {
  originalEntryId: string;
  key: string;
  effectiveDate: string;
  reason: string;
}

export async function reverseEntry(db: Database, bookId: string, request: ReversalRequest): Promise<string> {
  const result = await db.query("select finzo.reverse_entry($1,$2::bigint,$3,$4::date,$5)::text as id",
    [bookId, request.originalEntryId, request.key, request.effectiveDate, request.reason]);
  return String(result.rows[0].id);
}

export type ScopedBook = {
  entry(entryId: string): ReturnType<typeof entry>;
  entriesForSource(source: string): ReturnType<typeof entriesForSource>;
  accountActivity(accountId: string, options: ActivityOptions): ReturnType<typeof accountActivity>;
  reverse(request: ReversalRequest): Promise<string>;
  fiscalPeriodForDate(date: string): ReturnType<typeof fiscalPeriodForDate>;
  post(entry: Omit<Entry, "actor" | "bookId">): Promise<string>;
  trialBalanceForPeriod(options: TrialBalanceOptions): ReturnType<typeof trialBalanceForPeriod>;
  trialBalance(asOf: string): ReturnType<typeof trialBalance>;
};

export async function withBook<T>(pool: Pool, scope: BookScope, work: (book: ScopedBook) => Promise<T>): Promise<T> {
  const { tenantId, principalId, bookId } = scope;
  const client = await pool.connect();
  let active = true;
  let discard = false;
  function requireActive() {
    if (!active) throw new Error("Book transaction has ended");
  }
  try {
    await client.query("begin", []);
    await setTransactionIdentity(client, { tenantId, principalId });
    const access = await client.query("select finzo.can_access($1,false) as allowed", [bookId]);
    if (access.rows[0]?.allowed !== true) throw new Error("Book access denied");
    const result = await work({
      entry(entryId) {
        requireActive();
        return entry(client, bookId, entryId);
      },
      entriesForSource(source) {
        requireActive();
        return entriesForSource(client, bookId, source);
      },
      accountActivity(accountId, options) {
        requireActive();
        return accountActivity(client, bookId, accountId, options);
      },
      fiscalPeriodForDate(date) {
        requireActive();
        return fiscalPeriodForDate(client, bookId, date);
      },
      reverse(request) {
        requireActive();
        return reverseEntry(client, bookId, request);
      },
      post(entry) {
        requireActive();
        return post(client, { ...entry, bookId, actor: principalId });
      },
      trialBalanceForPeriod(options) {
        requireActive();
        return trialBalanceForPeriod(client, bookId, options);
      },
      trialBalance(asOf) {
        requireActive();
        return trialBalance(client, bookId, asOf);
      },
    });
    active = false;
    await client.query("commit", []);
    return result;
  } catch (error) {
    active = false;
    try { await client.query("rollback", []); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
export async function defineFiscalYear(db: Database, bookId: string, label: string, startsOn: string, periodEnds: readonly string[]) {
  await db.query("select finzo.define_fiscal_year($1,$2,$3::date,$4::date[])",
    [bookId, label, startsOn, periodEnds]);
}

export async function fiscalPeriodForDate(db: Database, bookId: string, date: string) {
  const result = await db.query(
    `select year_label, period_no, is_open, starts_on::text, ends_on::text from finzo.fiscal_periods
     where book_id=$1 and $2::date between starts_on and ends_on`, [bookId, date]);
  const row = result.rows[0];
  return row ? { fiscalYear: String(row.year_label), period: Number(row.period_no),
    isOpen: row.is_open === true, startsOn: String(row.starts_on), endsOn: String(row.ends_on) } : null;
}


export interface AccountDefinition {
  id?: string;
  code: string;
  type: "asset" | "liability" | "equity" | "revenue" | "expense";
  normalBalance?: "debit" | "credit";
  parentId?: string | null;
  isSummary?: boolean;
}

/** Create or replace the full account definition inside an authenticated admin transaction. */
export async function saveAccount(db: Database, bookId: string, account: AccountDefinition): Promise<string> {
  const result = await db.query("select finzo.save_account($1,$2,$3,$4,$5,$6,$7) as id",
    [bookId, account.id ?? null, account.code, account.type, account.normalBalance ?? null,
      account.parentId ?? null, account.isSummary ?? false]);
  return String(result.rows[0].id);
}


/** Close a fiscal period in an authenticated tenant administrator transaction. */
export async function closePeriod(db: Database, bookId: string, fiscalYear: string, period: number) {
  await db.query("select finzo.close_period($1,$2,$3)", [bookId, fiscalYear, period]);
}

