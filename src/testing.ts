import { accountActivity, entry, trialBalanceForPeriod, type Database } from "./index.js";
import type { ReportPeriod } from "./report-period.js";

export interface ExpectedJournalLine {
  accountId: string;
  side: "debit" | "credit";
  amountMinor: bigint;
}

async function readJournal(db: Database, bookId: string, entryId: string) {
  const journal = await entry(db, bookId, entryId);
  if (!journal) throw new Error(`Book ${bookId}, entry ${entryId}: expected a visible journal entry, found none`);
  return journal;
}

function expectEqual(context: string, expected: bigint | number, actual: bigint | number) {
  if (actual !== expected) throw new Error(`${context}: expected ${expected}, actual ${actual}`);
}

export async function assertJournalBalanced(db: Database, bookId: string, entryId: string) {
  const journal = await readJournal(db, bookId, entryId);
  let debit = 0n;
  let credit = 0n;
  for (const line of journal.lines) {
    if (line.side === "debit") debit += line.amountMinor;
    else credit += line.amountMinor;
  }
  expectEqual(`Book ${bookId}, entry ${entryId} on ${journal.effectiveDate}, credits matching debits`, debit, credit);
}

function counts(lines: readonly ExpectedJournalLine[]) {
  const result = new Map<string, number>();
  for (const line of lines) {
    if (typeof line.amountMinor !== "bigint") throw new TypeError("Expected bigint minor units");
    const key = `account ${line.accountId} ${line.side} ${line.amountMinor} minor units`;
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return result;
}

/** Compare all lines by immutable account ID, side and amount, including repeated lines. */
export async function assertJournalLines(db: Database, bookId: string, entryId: string, expected: readonly ExpectedJournalLine[]) {
  const journal = await readJournal(db, bookId, entryId);
  const wanted = counts(expected);
  const actual = counts(journal.lines);
  for (const key of new Set([...wanted.keys(), ...actual.keys()])) {
    expectEqual(`Book ${bookId}, entry ${entryId} on ${journal.effectiveDate}, occurrences of ${key}`,
      wanted.get(key) ?? 0, actual.get(key) ?? 0);
  }
}

/** Positive expected balances are debits; negative balances are credits. */
export async function assertAccountBalance(db: Database, bookId: string, accountId: string, asOf: string, expected: bigint) {
  const report = await accountActivity(db, bookId, accountId, { from: asOf, through: asOf, limit: 1 });
  expectEqual(`Book ${bookId}, account ${accountId} (${report.code}) as of ${asOf}, net minor units`, expected, report.endingMinor);
}

export type ExpectedTrialBalanceTotals = Pick<Awaited<ReturnType<typeof trialBalanceForPeriod>>["totals"],
  "debitMinor" | "creditMinor" | "endingDebitMinor" | "endingCreditMinor">;

export async function assertTrialBalanceTotals(db: Database, bookId: string, period: ReportPeriod, expected: ExpectedTrialBalanceTotals) {
  const report = await trialBalanceForPeriod(db, bookId, period);
  for (const column of ["debitMinor", "creditMinor", "endingDebitMinor", "endingCreditMinor"] as const) {
    expectEqual(`Book ${bookId}, ${report.from} through ${report.through}, ${column}`, expected[column], report.totals[column]);
  }
}
