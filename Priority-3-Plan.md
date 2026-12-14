# Priority 3 implementation plan

## Developer preview outcome

A developer can install Finzo in a host app, scaffold a posting rule, record a service invoice and a partial receipt, and trace a February receivable balance back to both documents. The deliverables below are ordered by dependency. API and command names are proposed.

## Current starting point

The PostgreSQL activity view already exposes posted debit and credit amounts, book, effective date, entry ID, source text, current account code, and permanent account ID. The TypeScript trialBalance(asOf) method returns signed net minor units by account code. Invoice posting, runtime book permissions, fiscal periods, journal audit events, and linked reversals are available. The CLI supports migrate, book:init, and post. Existing driver-backed tests are the place to verify report behavior under the runtime role.

## 1. Account activity and the shared reporting contract

Expose book.accountActivity(accountId, { from, through, cursor, limit }). Use the immutable journal and line-to-account links as the source. Add the original line ordinal to the reporting query. Order rows by effective date, entry ID, then line ordinal, including repeated lines for the same account in one entry. Return entry ID, source, debit, credit, running balance and the next cursor. Use the account UUID for selection so later code changes preserve history.

Calculate opening balance from all lines before the first date, movement from lines within both inclusive dates, and ending balance through the last date. Debit amounts minus credit amounts produce signed balances. Keep minor units exact through SQL and TypeScript. Calculate totals across the whole interval independently of page size. Use one database snapshot for each report's totals and detail. Support fiscal-period selection by resolving the book's stored boundaries. Choose posting accounts for the first preview; defer hierarchy rollups until they can be presented without double counting.

**Acceptance:** A February receipt against a January invoice has an opening receivable, one February credit and the correct ending receivable. A quiet period carries the opening balance forward. Same-day multiline entries paginate deterministically on a fixed dataset. Renaming and reusing a code keeps each account's activity separate. A reader cannot retrieve another book's rows by supplying its account UUID.

## 2. Period trial balance and reconciliation

Add book.trialBalanceForPeriod({ from, through }) alongside the existing as-of method. Return stable account IDs and codes, opening signed balances, separate debit and credit movements, and separate ending debit and credit balances. Place a positive ending net in the debit column and a negative net's magnitude in the credit column, even for an abnormal account balance. Include accounts with opening balances but zero movement and accounts that moved and ended at zero. Define an explicit includeZero option for otherwise inactive posting accounts.

Calculate report totals in one currency and book. Use the same line-level definitions as activity. Keep January postings and February reversals in their respective effective periods. Start with direct journal queries. Add caching only after measurement; any later cache must pass a rebuild comparison against journal-derived totals.

**Acceptance:** Each row reconciles to that account's activity. Total movement debits equal total movement credits, and total ending debits equal total ending credits. Test a non-calendar period, a reversal after the reporting cutoff, zero movement, and integer amounts above JavaScript's safe Number range. Existing trialBalance(asOf) callers retain their current output.

## 3. Source and journal drill-down

From an activity row, use book.entry(entryId) to return all journal lines, original submitted codes, permanent account IDs, amounts, source reference, actor, effective date, and reversal links. Add a book-scoped source lookup returning all related entries; a source can have multiple postings. Preserve existing source strings. If host applications need separate document type and ID, introduce optional structured references while continuing to read legacy entries and preserving retry equality for existing payloads.

The host owns document storage, routing, and document permissions. Supply a resolver example that opens a host invoice or receipt from a reference. Return the journal evidence and reference even if the host document has been archived or the reader lacks document access.

**Acceptance:** Follow trial balance → receivable activity → journal → authorized host invoice. Repeat for a receipt. Verify legacy sources, original/reversal navigation, repeated source references, and two books using the same document number without cross-book disclosure.

## 4. Accounting test assertions

Export framework-neutral helpers from a testing entry point, for example assertJournalBalanced, assertJournalLines, assertAccountBalance and assertTrialBalanceTotals. Use public read APIs and compare bigint minor units exactly. Require an explicit book and cutoff for balance assertions. Compare expected line multiplicities so duplicated lines cannot mask missing ones. Include account, date, expected value and actual value in failures.

**Acceptance:** Run the helpers with node:test against the migrated PostgreSQL fixture. Include deliberate failures for a wrong account, missing duplicate line and incorrect cutoff. Assert independently calculated expected amounts from the example below; comparing two reports alone could allow a shared calculation error to pass.

## 5. CLI scaffolding and the runnable example

Add finzo make:posting-rule <name> to generate an editable TypeScript rule and a matching test in the host project. The rule should return lines compatible with the existing posting API. Validate the destination, preserve existing files on name collisions and verify that the generated imports work from the installed package. Ship invoice-issued and payment-received examples. The receipt debits cash and credits accounts receivable. Give each document its own source reference and retry key.

**Acceptance:** In a clean temporary host app, install the packed package, generate a rule and run its test. Initialize the book, configure grants and periods, post both examples, print the trial balance, and open each source through the sample resolver. Re-running the scaffold must preserve developer edits. Retrying the example transactions must preserve balances.

## Release fixture and expected results

Use a zero-opening USD book. Issue INV-101 for $1,000 on January 28 and collect $600 on February 3 under receipt RCPT-201. The host receipt references INV-101.

| Check | January 31 | February 28 |
|---|---:|---:|
| Accounts receivable ending debit | $1,000 | $400 |
| Cash ending debit | $0 | $600 |
| Service revenue ending credit | $1,000 | $1,000 |
| Movement debits / credits for the month | $1,000 / $1,000 | $600 / $600 |
| Ending debit / credit column totals | $1,000 / $1,000 | $1,000 / $1,000 |

February receivable activity must show $1,000 opening debit, $600 credit movement and $400 ending debit. The developer preview is ready when the packaged host example reproduces these values, the source links open the correct documents, and the SQL, unit, driver-backed and scaffold tests pass.
