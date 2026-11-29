# Claude Doc edits still needed

**Owner decisions 2026-11-29 (this PR): already applied in the Doc (rev 317).** The Decisions list, FR-2a, FR-5, FR-6, FR-7, FR-24, Flow 0, Flow 3 step 5, Scope, the Stack line, the Security owner-account, Retention and Reliability lines, and the waitlist\_entries and sms\_opt\_ins rows. The S-5 decision (#99) was brought over at the same time. D-9, D-12 and D-13 were added to the Doc's list as decided; the Doc still lacks the other items added on main after rev 268 (D-10, D-11, D-19, O-43-1, the Google guard, operator alert, paused import, sign-out scope and digest retry items). Everything below is still pending.

The Claude Doc (https://claude.ai/artifact/2MP1j84JD2TXC7B8SwriPs) was last brought level with `docs/SPEC.md` at main 33bea94 (Doc rev 268). These later PRs changed `docs/SPEC.md` only, mostly in the **Implementation status** table:

| PR                                                      | Rows                                                                                         |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| #44 (job scheduler)                                     | FR-2a, FR-5, FR-6, FR-11, FR-12, FR-13, FR-22                                                |
| #53 (monthly report)                                    | FR-17                                                                                        |
| #58 (status after #54 operator alerts and #55 Node pin) | FR-11, FR-19, FR-24                                                                          |
| sync-2026-11-26-02 (SPEC sync at main f3d6d49)          | FR-2, FR-7, FR-17, FR-23, new Retention (Security) row                                       |
| #72 (opt-out confirmation, F-9-2)                       | FR-8                                                                                         |
| sync-2026-11-26-04 (SPEC sync at main 9f7a119, #74)     | FR-5, FR-6, FR-7, FR-8, FR-9, FR-13, FR-17, FR-19, FR-20, FR-23, FR-24, Retention (Security) |
| sync-2026-11-26-05 (SPEC sync at main 6a3b21d)          | FR-8, FR-13, FR-17, FR-19                                                                    |
| D-19 carrier-failure fallback (audit-2026-11-26-04)     | FR-6, FR-17, FR-19                                                                           |

sync-2026-11-26-02 also changed two lines outside the table: the header line ("Last synced against main f3d6d49") and a new item under **Decisions needed**, "Consent evidence retention (D-13, …)", added after D-12.

Simplest fix: replace the Doc's text with `docs/SPEC.md` from main and keep the two diagrams. The sessions that made these edits had no Claude Docs connector, so the owner applies them (CLAUDE.md, Source of truth).

#69 also changed FR-9's requirement text (a duplicate skip stays skipped) and marked the F-7-4 item under **Decisions needed** decided.

sync-2026-11-26-04 also changed, outside the table: the header line (then 9f7a119); the **Data model** rows for businesses (offboarded\_at) and review\_requests (outcome\_unknown, send\_attempts, maybe\_sent\_at) and a new optout\_confirmations row; under **Decisions needed**, the F-40-1 item is marked resolved by #68, and the D-11 item says F-9-2 is fixed by #72. Doc rev 279 already has #73's FR-13 row, which still lists F-40-1 as missing and the D-2 entry point as "Missing"; this PR's FR-13 row replaces it (F-40-1 fixed by #68), and the F-40-1 item is now ticked.

sync-2026-11-26-05 also moved the header line to 6a3b21d.

sync-2026-11-27-01 (SPEC sync at main 113f99f) moved the header line to 113f99f and the first sentence under **Implementation status** to "Status of each requirement on main at 113f99f (2026-11-27)." No row changed.

When a later PR changes `docs/SPEC.md`, make the same edit in the Doc, or list it here.

The D-2 and multi-business accounts PR (2026-11-26: change note, FR-13, new FR-25 and its status row, account\_businesses in the Data model, the Security scoping line, the Week 2 gate, D-2 decided, the F-40-1 note, new items D-14 to D-18) was applied to the Doc directly (Doc rev 279) and needs no further Doc edit. In the Doc, D-14 to D-18 sit at the end of the list, where D-13 will also go once the items above are applied.

The D-19 PR (audit-2026-11-26-04, owner decision 2026-11-27) also changed, outside the table: FR-6's requirement text (adds "a text Twilio accepted but later reports undelivered or failed counts as failed (decided 2026-11-27, D-19)" before "; email carries") and a new ticked item under **Decisions needed**, "Carrier failure after Twilio accepts a text (D-19, FR-6)", after D-18. The same PR (audit fixes O-66-1, O-66-3, O-62-1) also adds two **Data model** rows after optout\_confirmations: pending\_receipts and job\_runs (copy them from `docs/SPEC.md`).

#82 (FR-9 window, audit O-43-1) changed the **Implementation status** FR-9 row and the end of the **Data model** review\_requests notes ("; maybe\_sent\_at is the first time a send (text or email) may have reached the customer and also dates the 90-day rule (FR-9, #82)"). It also changed FR-9's requirement text (adds "; a request counts from the first time it may have reached the customer to the last (a send whose outcome is unknown counts, and still counts if the request is later skipped) (decided 2026-11-27, O-43-1)" before " | Must") and added a ticked item under **Decisions needed**, "Which date an ask counts from (O-43-1, FR-9)", after D-19 (owner decision 2026-11-27). Copy all four from `docs/SPEC.md`.

sync-2026-11-27-02 (SPEC sync at main 9d771e1) moved the header line to 9d771e1, the first sentence under **Implementation status** to "Status of each requirement on main at 9d771e1 (2026-11-27).", and added a last sentence to the FR-9 status row ("A request that may have gone out still counts after it is later skipped …"). Copy them from `docs/SPEC.md`.

sync-2026-11-27-04 (SPEC sync rerun at main 9d771e1) changed the **Implementation status** FR-9 row: its status is now "Implemented, one failure-path gap (noncompliant)", and the row ends with the T-82-1 note (test in #88) and the A-82-1 gap (fix in #87). Copy the row from `docs/SPEC.md`.

The Google endpoint guard PR #86 (2026-11-27, SPEC Provider notes: Google OAuth) adds one **Implementation status** row after "Retention (Security)": "Google least privilege (Provider notes)". Copy the row from `docs/SPEC.md` into the Doc.

sync-2026-11-27-07 (SPEC sync at main c8b15b9) changed, in **Implementation status**: the first sentence ("Status of each requirement on main at c8b15b9 (2026-11-27)."), the FR-9 row (back to Implemented: #87 fixed A-82-1, #88 pins T-82-1), the FR-2a row (adds the #91 sentence on CRLF key line endings) and the "Google least privilege (Provider notes)" row (now "Implemented, one coverage gap (noncompliant)", with the A-86-1 gap and what the scan does not check). It also moved the header line to c8b15b9 and added an open item under **Decisions needed**, "Google guard scope (O-86-1, O-86-2, Provider notes)", after the O-43-1 item. Copy all of them from `docs/SPEC.md`.

#94 (audit O-46-1, 2026-11-27) changed the **Implementation status** FR-6 row: after "refusals are final and texts are not retried (#71, audit F-12-2, F-12-3)." it adds two sentences on a database error after the provider call (#94) and the gap left for the owner (the reminder and the operator alert). Copy the row from `docs/SPEC.md`.

The retention purge PR #95 (audit O-59-1, 2026-11-28) adds one sentence to the **Implementation status** "Retention (Security)" row, before "Offboarding itself has no app path yet (FR-20).": "In both steps a business or location whose delete fails is rolled back (for a location, only its failing batch of up to 500 customers), logged by ID and error code only and skipped, the others are still deleted in the same run (after 3 lost database connections in a row the step stops, and the rest wait for the retry or the next daily run), and the step then fails so the queue retries the purge job (audit O-59-1, PR #95)." Copy the row from `docs/SPEC.md`.

#102 (pool client leak and pool timeouts, 2026-11-28, SPEC Reliability, D-11) changed two **Implementation status** rows: the FR-6 row gets one sentence after "logged by row ID and error class only (#94, audit O-46-1)." (a pool timeout there is logged by row ID and stops the run for a retry), and the FR-8 row gets one sentence after "reported to the operator once (#63)." (a failed BEGIN no longer leaks a pool connection, so /api/sms/inbound keeps working). Copy both rows from `docs/SPEC.md` into the Doc.

#97 (offboarded intake, 2026-11-28, FR-20) changed the **Implementation status** FR-20 row: after "review polling skips offboarded ones." it adds the sentence about CSV and Sheet intake refusing an offboarded business. Copy the row from `docs/SPEC.md` into the Doc. Under **Decisions needed**, the S-5 item's "Main imports for any status and sends only for live businesses." now reads "Main imports for any status except offboarded (#97) and sends only for live businesses." (status note only; the decision stays open).

sync-2026-11-28-06 (SPEC sync at main 5c6b909) changed, in **Implementation status**: the first sentence ("Status of each requirement on main at 5c6b909 (2026-11-28)."), the "Google least privilege (Provider notes)" row (now "Implemented (#86, #92)"; the A-86-1 gap sentence is replaced by the root-only skip rule) and the FR-13 row (adds the #98 sentence on the low-rating idempotency key before "Missing:"). It also moved the header line to 5c6b909 and added two open items under **Decisions needed** after the Google guard scope item: "Operator alert for unrecorded send outcomes and failed purges (O-46-1, O-59-1, …)" and "Import while paused (FR-20, S-5)". Copy all of them from `docs/SPEC.md`. #78 had already changed the FR-13 row (D-2 entry point); copy the whole row.

The S-5 decision (owner, 2026-11-28, same PR as sync-2026-11-28-06) changed: **Flow 0** step 3 (ends "nothing is sent while the business is in onboarding; the operator may load customers …"), **FR-24**'s requirement text (ends "nothing is sent until the operator switches it to live; customers may be imported during onboarding (decided 2026-11-28, S-5)"), the **Implementation status** FR-24 row (the "CSV and Sheet import do not refuse a business in onboarding" gap removed) and FR-20 row (the "(S-5 open)" note), under **Decisions needed** the S-5 item (now ticked, Decided 2026-11-28) and the first sentence of the D-7 item, and the "Fake or spam signups" row under **Risks**. Copy all of them from `docs/SPEC.md`.

sync-2026-11-28-07 (rerun at main 5c6b909, stacked on #99) changed the **Implementation status** FR-13 row (adds the A-78-1 sentence at the end, after "(FR-25)"; updated after #100 merged to say #100 fixed it) and added an open item under **Decisions needed**, "Sign-out scope (A-78-1, FR-13, FR-24, Security)", after "Import while paused". Copy both from `docs/SPEC.md`.

PR #106 (feature run 2026-11-29) changed the **Implementation status** FR-13 row: the sentence that began "The low-rating email's idempotency key is the location plus a SHA-256 of its set of review IDs, so a retry that covers more reviews never reuses an earlier key (#98, audit O-40-2)." now reads as in docs/SPEC.md (the key also hashes the email as sent, reviews listed lowest rating first, unchanged retry delivered once, and the digest gap). Copy that sentence into the Claude Doc.

sync-2026-11-28-08 (SPEC sync at main c1a2a62) moved the header line and the first sentence under **Implementation status** to c1a2a62 ("Status of each requirement on main at c1a2a62 (2026-11-28)."), changed in the FR-13 row "fixed by #100 after this sync" to "fixed by #100, checked on main c1a2a62 with a test", and in the Sign-out scope item under **Decisions needed** "#100 (merged after this sync)" to "#100 (merged 2026-11-28)". Copy them from `docs/SPEC.md`.

sync-2026-11-29-01 (SPEC sync at main 51e3ffb) moved the header line to 51e3ffb, the first sentence under **Implementation status** to "Status of each requirement on main at 51e3ffb (2026-11-29).", and added an open item under **Decisions needed** after Sign-out scope: "Digest retry after a lost send (FR-13, Flow 3 step 5, Reliability)". Copy them from `docs/SPEC.md`.

sync-2026-11-29-02 (SPEC sync at main 0cb8c97) moved the header line to 0cb8c97, the first sentence under **Implementation status** to "Status of each requirement on main at 0cb8c97 (2026-11-29).", and in the **Decisions needed** item "Digest retry after a lost send" changed "Open (feature-run review of open PR #106, SPEC sync 2026-11-29; checked on main 51e3ffb)" to "Open (feature-run review of PR #106, merged 2026-11-29; SPEC sync 2026-11-29; checked on main 51e3ffb and 0cb8c97)". Copy them from `docs/SPEC.md`. The FR-13 row sentence from #106 (listed above) is still pending in the Doc.
