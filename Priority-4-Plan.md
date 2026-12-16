# Priority 4 implementation plan

## Outcome

Finzo applies the same approval, separation-of-duties, and period-state rules to people, service accounts, CLI commands, imports, retries and reversals. A caller cannot post by bypassing the application API. Every control decision records which policy version and evidence applied.

## Current state and scope

The ledger has explicit tenant membership and per-book reader/poster grants, an authenticated posting actor, atomic retries, immutable journal entries and append-only posting events. Fiscal periods currently have a single open/closed flag; a tenant admin can close a period and posting is blocked at the database boundary. There are no drafts, approval records, thresholds, soft close or hard close. The current close function does not yet verify that a period is reconciled or that required workflow tasks are complete. This plan adds controlled workflow before posting. Cryptographic audit-chain verification remains later roadmap work.

## 1. Authorization primitives and control evidence

Define book-scoped capabilities for draft creation, draft editing, submit, approve, post, manage rules, soft close, hard close and reopen. Keep tenant administration separate. Grant ordinary posting through workflow roles and policy decisions, with an explicit migration plan from existing poster grants. Human and service principals use the same authorization path. Add a book-level control policy with a monotonically increasing version, effective dates and recorded actor. Each approval, posting decision and close action records the applicable version.

Represent workflow transitions as append-only events with actor and database timestamp. Store the draft payload hash at submission and each approval. Make comments or rejection reasons explicit. Restrict direct mutation so all transitions pass through security-definer commands. Add request keys to submit, approve and close commands when callers may retry after a timeout.

**Acceptance gate:** Test tenant and book boundaries for every command. Prove an application role cannot edit workflow tables or call internal transition functions. Service principals cannot receive implicit human approval. Every saved event has actor, timestamp, book, object, action and policy version.

## 2. Draft journal lifecycle

Add immutable revisions for editable journal drafts. A user may create and edit a draft until submission. Submission validates balanced lines, account ownership and posting-account status, fiscal date coverage, source reference, currency scale and idempotency key. Submission freezes the revision and opens its approval route. Editing afterward creates a new revision and invalidates prior approvals.

Track states as draft, pending, rejected, approved, posted and voided. Store posted entry ID on the workflow record so a retried post cannot create another journal. Allow a rejected draft to be corrected into a new revision and submitted again. Allow voiding a draft with a reason. Keep posted correction on Finzo's linked reversal and adjustment paths.

**Acceptance gate:** Prove a draft is editable only before submission, submission rejects an unbalanced entry, a post failure leaves workflow approved/retryable, and approval never silently applies to changed lines. Verify multiple revisions preserve prior submitted evidence.

## 3. Separation of duties and approval routes

Add versioned declarative routes by amount, account class, dimension and source type. Support one or multiple approvers, amount tiers, sequential or parallel approval, delegation with traceable authority, and reject / return-for-edit decisions. Require a different principal for draft submit, approval and final posting according to policy. Support independent second approval above the configured threshold. The final posting command checks approvals again inside the posting transaction, so a UI cannot skip the requirement.

Do not let the developer-supplied organization posting rule grant its own approvals or modify Finzo authorization state. A custom rule proposes accounting lines. The kernel validates the final immutable submitted revision and selected policy route.

**Acceptance gate:** Cover under-threshold and over-threshold transactions, dual approval, same-user conflicts, disabled approvers, delegated approval, policy changes between submit and post, and simultaneous final posts. A service account with post capability but no independent approval cannot satisfy a human approver requirement.

## 4. Period states and close evidence

Replace the boolean with explicit open, soft-closed and hard-closed states and close records. Open allows ordinary posting. Soft close restricts posting to designated adjusting entries and authorized close staff with a reason. Hard close blocks all new effective-date postings, including backdated reversals, unless an explicitly controlled reopen is completed. Define whether reversals are ever eligible during soft close. Use row locking so a post and state transition have one serial outcome.

A close checklist should capture reconciliations, subledger tie-outs, unresolved exceptions, reviewer approval, trial-balance snapshot and close timestamp. Require the configured approvals before hard close. A reopen command records actor, reason, authorizing reviewer, prior close and policy version. Reopening must not rewrite existing journals or prior snapshots.

**Acceptance gate:** Race normal and adjusting posts against soft close, then all posts and reversals against hard close. Verify each accepted operation appears in the close snapshot or is rejected. Deny hard close with required unresolved items. Verify reopen evidence and ensure closing again creates a new close record without erasing prior evidence.

## 5. Control reporting and operations

Expose pending approvals, rejected drafts, policy failures, close checklist status, late entries, reopened periods and service-account actions through read APIs. Allow book-scoped CSV export of control events for external audit. Provide admin commands for policy status and close health. Add redacted policy evaluation explanations that reveal enough to act without leaking another book's data.

**Acceptance gate:** Reconcile reports to immutable workflow and close events. Test role filtering, book isolation, export cutoff and large books with pagination. Demonstrate the invoice-to-approval-to-post-to-close evidence chain from the host application.

## Delivery sequence

1. Authorization matrix, schema and security-definer command boundaries.
2. Draft revisions, submission and transition evidence.
3. Versioned approval routing and same-transaction final checks.
4. Soft and hard close states, checklist and snapshots, then controlled reopen.
5. Control dashboards, exports, operator guidance, migration tests and host-app walkthrough.

Do not introduce cryptographic hash chains or general compliance frameworks in this phase. Run migrations and acceptance tests against a populated disposable database, and test CLI, API, human and service-principal flows with the same permission rules.

## Review findings and proposed policy defaults

The roadmap requires independent approval, invalidation after edits, consistent enforcement across callers and reliable period locking. The five steps above cover these requirements. The highest implementation risk is a second way to post through an existing command. Enforce the policy inside PostgreSQL for both ordinary postings and linked reversals before enabling approval requirements in any book.

Use these proposed defaults for the acceptance scenarios. Thresholds and staffing rules are configurable examples.

- Preserve existing reader and poster access on upgrade. Give existing books an explicit baseline policy with no required approvals until an administrator enables a route. Map closed periods to hard-closed and preserve open periods. Keep the existing close command subject to the new hard-close requirements.
- Evaluate the sum of debits once per journal in whole book minor units. Resolve account rules using stable IDs. Introduce validated source types and dimensions before enabling routes that depend on them. Missing required routing data blocks submission. Require resubmission when the active policy changes before posting.
- Permit only approved adjustments during soft close. Block reversals in that period and allow corrections dated in a later open period. Reopen into soft close with independent authorization. A completed retry still checks current access and returns its original result without a new transaction effect.
- Store rejected business decisions as committed workflow events. Capture denied attempts separately if the transaction aborts. A rollback also removes log rows written in that transaction. Use host-supplied reconciliation evidence until dedicated reconciliation modules are available.

## Acceptance test matrix

Run against a disposable PostgreSQL database using the runtime role and verified transaction identity. Use tenant A with books A1 and A2 and tenant B with book B1. Repeat document numbers across books. In A1 assign separate identities for preparer, two reviewers, poster, close manager, policy administrator and service poster. Use January and February 2026. For denials verify both the error and absence of unintended changes from a second connection.

### 1. Authorization and migration

| ID | Exercise | Expected outcome |
|---|---|---|
| A01 | Upgrade a populated book with open and closed periods, grants, journals and reversals. Run migrations twice. | Existing balances, IDs, access and audit history match the original. Closed dates still reject writes. No duplicate policy or control events appear. |
| A02 | For each control command use an authorized identity, a reader, an ungranted A2 member and a B1 identity. | Only the authorized identity succeeds. Errors reveal no foreign document, policy or actor details. |
| A03 | Try direct workflow writes, event edits and private functions as the runtime role. Reuse a pooled session after rollback. | PostgreSQL rejects direct changes. The next transaction inherits no prior identity. |
| A04 | Change a threshold, grant and delegation. Attempt to alter the old policy version. | Each change records book, actor, timestamp, old and new values and policy version. Prior evidence remains readable and immutable. |

### 2. Draft lifecycle

| ID | Exercise | Expected outcome |
|---|---|---|
| D01 | Submit separate drafts with imbalance, fractional minor units, foreign or summary account, missing source, missing key or uncovered date. | Each fails independently. No submitted revision, approval task or ledger activity is created. |
| D02 | Approve revision 1. Change amount, account, date or source in separate runs. Attempt to post using revision 1 approval. | Revision 2 requires resubmission. Old approvals and hashes remain visible only as historical evidence. Neither revision can post under stale approval. |
| D03 | Reject with a reason, correct, resubmit and void before posting. Try to edit the voided draft or void a posted entry. | Each valid transition retains its reason and revision. Terminal states reject changes. Only posted entries affect balances. |
| D04 | Submit from two sessions with the same key. Then repeat the key with changed content. | One revision and one approval route exist. Identical retries return that revision. Changed content returns a conflict. |

### 3. Approval enforcement

| ID | Exercise | Expected outcome |
|---|---|---|
| P01 | Require one reviewer below $10,000 and two at or above it. Submit $9,999.99, $10,000 and $10,000.01, including split debit lines. | Routes require one, two and two reviewers respectively. Splitting lines or including the credit side does not distort the threshold. |
| P02 | Submitter attempts approval, one reviewer votes twice, and an approver attempts final posting under strict separation. | No conflicted identity advances the route. Two independent reviewers and a separate poster can complete it. |
| P03 | Exercise sequential and parallel routes, valid delegation, expired delegation and a delegate representing both reviewers. | Enforce sequence only when configured. Count each independent decision once. Record delegate and delegator. Reject expired or conflicting authority. |
| P04 | Activate a stricter policy after approval. In separate runs revoke the reviewer or poster before posting. | Stale policy requires resubmission. Revoked reviewer evidence cannot satisfy the route. A revoked poster cannot post or retrieve a prior posting via retry. |
| P05 | Attempt unapproved posting and reversal via the API, CLI, job, import and public SQL commands where supported. Include a service actor and a custom rule claiming approval. | Each applicable path enforces the same route. The service actor cannot fill a human approval slot. Approved commands succeed once. |
| P06 | Race two final posts with different request keys against one approved revision. Inject an audit write failure separately. | At most one entry links to the revision. Failure leaves no partial journal or event and the approved revision remains retryable. |
| P07 | Match multiple amount, source and account rules. Remove a required dimension and rename a targeted account. | All required approvals apply. Missing routing data blocks submission and renaming cannot bypass an account rule. |

### 4. Period transitions

| ID | Exercise | Expected outcome |
|---|---|---|
| C01 | During soft close try an ordinary post, a reversal and an adjustment missing permission, approval or reason. Then supply all three. | Only the fully authorized adjustment posts. The evidence identifies its author, reviewer and reason. |
| C02 | Attempt hard close with an unresolved required item, missing tie-out or missing reviewer. Resolve each and retry. | Incomplete checklists leave the period unchanged. Successful close stores one snapshot and links all supporting evidence. |
| C03 | Hard-close January. Try a January adjustment, a backdated reversal, an identical committed retry and a February reversal of a January entry. | January rejects both new writes. The authorized retry returns its original ID. February accepts the approved correction while the January snapshot stays intact. |
| C04 | Use two connections and verify actual lock waits. Run both lock orders for postings versus close, including adjustments and reversals. Repeat with the lock holder rolling back. | A posting committed first is reflected in the closing totals. A close committed first enforces its new state. Rollback releases the lock and preserves the prior state. |
| C05 | Attempt self-authorized reopen, then reopen with independent approval and a reason. Adjust and close again. | Self-authorization fails. The second close has a new snapshot linked to the prior close. Both snapshots remain reproducible. |
| C06 | Submit two close requests concurrently and repeat a successful request after losing its response. | There is one state transition, one snapshot and one close event. An identical retry returns the original result. |

### 5. Reporting and release walkthrough

| ID | Exercise | Expected outcome |
|---|---|---|
| R01 | Compare pending, rejected, late, reopened and service activity reports with a known event set. Include an aborted write. | Counts and actors match committed evidence. Aborted writes never appear as successful postings. |
| R02 | Export a book across multiple pages with matching event timestamps. Add an event after the export cutoff and repeat as a restricted reader. | Each eligible event appears once in stable order. Later events and unauthorized books are excluded. CSV preserves quoted comments and line breaks. |
| R03 | Submit a $12,000 January service invoice. Collect two independent approvals, post once, hard-close January and approve a full February reversal. | January closes with $12,000 receivable debit and $12,000 revenue credit. February cumulative balances return to zero. Trace both journals to the source, revisions, approvals, policy versions and posting events. |

## Release decision

Treat A01–A04, D01–D04, P01–P07, C01–C06 and R01–R03 as planned cases. Record the test name, migration version, result and evidence for each when implemented. Run the existing posting, retry, reversal, audit and reporting regression suites alongside them. Document any unsupported adapter or deferred policy option before claiming coverage.
