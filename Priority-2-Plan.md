# Priority 2 implementation plan

## Delivery goal

A host application can post a business event once, safely retry it after a lost response, and later reverse it in an open period. An accountant can trace both entries to their source, actor, and recording time. Ship this in four reviewable changes, each with a live PostgreSQL acceptance gate.

## Starting point

Migrations 001–005 already provide database-side balancing, exact minor units, immutable journal payloads, stable account links, book authorization, fiscal period assignment, a unique (book_id, request_key), and stored source, actor, effective date, and recorded timestamp. The TypeScript post and withBook APIs use the same database posting function. Existing SQL tests exercise sequential retries and account renames. The Node tests use a database double. A configured fiscal period currently means its dates exist; it has no posting status. Linked reversals and a separately queryable journal-event history remain to be built.

## 1. Prove atomic posting and enforce postable periods

Keep finzo.post as the authorized database boundary. Have CLI, import, and worker entry points call the same command as the host API. Use the caller's checked-out connection when a source record and its journal must commit together. Retain the journal, line-to-account links, idempotency key, and subsequent audit insert in that transaction.

Add an open/closed posting gate to fiscal periods, defaulting existing periods to open on upgrade. Use a row lock shared by posting and close so their commit order determines whether the post succeeds. Reserve soft-close overrides and close approvals for Priority 4. Honor a previously committed identical retry after close, subject to current authorization.

**Acceptance gate:** Run the public TypeScript API through a real PostgreSQL driver under the runtime role. A summary account on the second line must roll back the header and first account link. A host transaction aborted after posting must leave neither invoice nor journal. Reject unbalanced entries and direct updates/deletes of posted records and links. Race close against posting in both lock orders. Verify consistent outcomes from a separate connection after commit.

## 2. Prove duplicate-request behavior under concurrency

Retain the book-scoped unique key and existing JSONB payload comparison. For ordinary posts, line order, actor, source, effective date, and line content are significant. Document those semantics and expose a stable conflict error callers can distinguish from temporary database failures. Look up a committed result after checking authorization and before resolving mutable codes or period status. Reuse the same request key for every attempt at the same business operation. At stronger transaction isolation, retry serialization failures at the host transaction boundary with that key.

**Acceptance gate:** Coordinate two independent database connections so their submissions overlap. Identical payloads yield the same entry ID and one set of account links. Different payloads under one key yield one success and one conflict. If the first writer rolls back, the waiting writer can succeed. Simulate a lost response by dropping the client after commit and retrying. Verify independent use of the same key in two books and denial after a caller loses its posting grant.

## 3. Record committed journal events

Add append-only journal events for posting and reversal. Store an event ID, book, entry ID, event kind, authenticated actor, source, request key, effective date, and database recording time. Index by book and entry. Link events to same-book entries and enforce one creation event per entry. Record the event inside the posting transaction. Give authorized readers book-scoped access and reserve inserts for the posting path. Add a history query that returns the events for an entry and its correction.

For existing postings, derive a historical posting event from the journal metadata, mark its origin as backfilled, and preserve the original recorded timestamp. Make the migration safe to rerun. Failed attempts belong in separate operational logging if later needed because a rolled-back transaction cannot retain its own audit insert.

**Acceptance gate:** A successful post has exactly one event, including after concurrent retries. Force an audit write failure in a disposable test database and verify the journal and links roll back. Check event visibility across books, runtime update/delete denial, and a populated-database upgrade. The original journal remains the source for line details.

## 4. Add linked full reversals

Expose book.reverse with original entry ID, reversal effective date, reason, and a new request key. Derive the actor from transaction identity. Store a same-book reference to the original and a unique constraint allowing one full reversal per original. Start with full reversals of ordinary entries. Use a separate adjusting journal for a partial correction.

Generate opposite debit/credit lines from the original stable account IDs and exact amounts. A rename or reuse of an old code must never redirect the reversal. Reuse the atomic posting machinery, period validation, and audit writer. Identify retries by the reversal command's original inputs, before deriving lines from today's chart. An identical authorized retry returns the committed reversal. A second key targeting the same reversed entry gets an explicit already-reversed result. Keep the original and its audit event intact.

**Acceptance gate:** Post a January invoice for 100,000 minor units, rename its receivable account, then reverse in February. January's as-of balance remains 100,000 and February's cumulative balance for that account is zero. Verify both directions of the link, the recorded reason and actor, and one event for each entry. Reject cross-book references, closed reversal dates, and reversal of a reversal. Race two reversal requests and prove that only one commits and no orphan event remains.

## Release checklist

- Run the existing unit and SQL suites, the new driver-backed concurrency suite, and upgrade tests against a populated Priority 1 database.
- Cover post, retry, conflict, and reverse through the documented host API. Exercise any CLI/import/job adapter against the same contract.
- Publish the migration order, open-period default, request-key rules, error meanings, and one invoice-to-reversal example. Keep cryptographic audit verification and approval workflows in their existing roadmap phases.
