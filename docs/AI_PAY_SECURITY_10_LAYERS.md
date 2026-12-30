# ChowOnCampus AI Pay — 10-Layer Security Standard

## Status and scope

This is the security implementation specification for AI Pay. It is not proof that controls are implemented, independently tested, or production-ready. No real bank transfer is enabled by this document. Provider execution remains disabled until the business has an approved provider arrangement, secure credentials, verified webhook handling, reconciliation, and operational approval.

Security controls must be enforced by the backend. A hidden button, frontend check, AI response, or admin dashboard display is not an authorization boundary.

## Layer 1 — Identity and session security

Required controls:
- Store passwords using a modern password-hashing algorithm with per-password salts; never store plaintext or reversible passwords.
- Require multi-factor authentication for Ultimate Admin and other privileged accounts before enabling payment administration.
- Regenerate session identifiers after login and privilege changes.
- Use secure, HttpOnly, SameSite cookies in production; enforce TLS.
- Apply idle and absolute session expiry, logout invalidation, and session revocation after credential reset or suspected compromise.
- Notify users of new-device and unusual-login events without exposing secrets.
- Rate-limit authentication attempts and use progressive delays. Do not reveal whether a username exists.

Acceptance tests:
- A logged-out or expired session cannot access protected routes.
- A normal admin or agent cannot satisfy Ultimate Admin authentication.
- Session identifiers rotate after authentication.
- Repeated failed logins are throttled and do not disclose account existence.

## Layer 2 — Role and resource authorization

Required controls:
- Enforce authorization on every API request, not only in the UI.
- Apply least privilege to student, agent, merchant, support, admin, and Ultimate Admin roles.
- Check resource ownership and assignment on every order, payout request, beneficiary, and audit lookup.
- Deny by default when identity, role, assignment, or resource state is missing or ambiguous.
- Keep sensitive actions separate from read-only dashboard access.
- Require fresh authentication and, where feasible, a second authorized approver for high-risk beneficiary changes.

Acceptance tests:
- An agent cannot read another agent's order or payment history.
- A merchant cannot read another merchant's beneficiary or payout records.
- A normal admin cannot invoke Ultimate Admin endpoints.
- Changing an ID in a URL or request body never grants access to another user's resource.

## Layer 3 — Network and transport security

Required controls:
- Serve production traffic over HTTPS only and enable HSTS after HTTPS is correctly configured.
- Set restrictive security headers, including an appropriate Content Security Policy, frame protections, MIME sniffing protection, and referrer policy.
- Restrict cross-origin access to explicitly approved origins; do not use wildcard credentialed CORS.
- Keep database and provider endpoints private where the hosting environment supports it.
- Apply request size limits appropriate to each route; do not accept unnecessarily large JSON bodies globally.
- Use provider IP allowlists only as an additional control, never as a replacement for signature verification.

Acceptance tests:
- Production HTTP requests redirect to or are rejected in favor of HTTPS.
- Unapproved origins cannot read credentialed API responses.
- Oversized and malformed requests are rejected safely.

## Layer 4 — Application and input security

Required controls:
- Validate request bodies with explicit schemas, types, lengths, and allowlists.
- Use parameterized SQL for all database queries.
- Encode untrusted data on output and avoid unsafe HTML insertion.
- Apply CSRF protection to cookie-authenticated state-changing requests.
- Protect against XSS, SQL injection, path traversal, mass assignment, and unsafe object-property updates.
- Use route-specific body limits and safe error messages; keep stack traces and internal details out of client responses.
- Keep dependencies updated and run automated vulnerability checks.

Acceptance tests:
- Malformed IDs, unexpected fields, oversized strings, and invalid numeric values are rejected.
- User-supplied text cannot execute as HTML or script in dashboards.
- Database input is treated as data, not executable SQL.
- Error responses do not expose stack traces, secrets, or internal filesystem paths.

## Layer 5 — Database and data protection

Required controls:
- Use encrypted connections to the database and least-privilege database credentials.
- Encrypt sensitive beneficiary values using authenticated encryption with keys stored outside the database and source repository.
- Never store provider API secrets, passwords, PINs, OTPs, or full account numbers in logs.
- Mask account numbers in API responses and dashboards; expose only the minimum needed to an authorized workflow.
- Separate operational data from audit data where practical and restrict access to backups.
- Define backup retention, encryption, restore testing, and deletion policies.
- Avoid relying on local JSON storage for production payment state or concurrent money movement.

Acceptance tests:
- API responses and logs do not contain full account numbers or provider secrets.
- Encrypted beneficiary data cannot be decrypted without the external key.
- Backup restoration is exercised and documented.
- Database credentials cannot perform unrelated administrative operations.

## Layer 6 — Merchant beneficiary security

Required controls:
- Use versioned beneficiary records. Keep the current approved beneficiary active while a replacement remains pending.
- Verify account name using the selected provider's official account-resolution service when available.
- Record who submitted, verified, approved, rejected, suspended, or replaced each version and when.
- Require merchant identity and ownership checks appropriate to the provider and business model.
- Agents cannot create, edit, approve, or override beneficiary records.
- Never trust an account number submitted by an agent as the destination. Match it to the active approved beneficiary and use the stored beneficiary identifier/token.
- Require dual control for high-risk changes where operationally feasible.

Acceptance tests:
- A pending replacement never displaces the active approved beneficiary.
- Suspended, rejected, or unverified beneficiaries cannot be used.
- Agent-submitted mismatched bank details are rejected.
- Every beneficiary state change creates an append-only audit event.

## Layer 7 — Transaction and payout integrity

Required controls:
- Derive amount, currency, merchant, and allocation exclusively from authoritative server-side order data.
- Use integer minor units for monetary calculations and explicit currency.
- Require confirmed customer collection and an approved funds-flow arrangement before payout.
- Reserve one payout intent per merchant allocation using a database transaction and a unique idempotency key.
- Enforce per-order, per-merchant, and daily limits.
- Block cancelled, refunded, disputed, already-paid, or otherwise ineligible allocations.
- Treat provider timeouts as unknown/pending and reconcile before any retry.
- Mark paid only after a verified provider status or signed webhook confirms the exact amount, currency, destination, and reference.
- For multi-merchant orders, track each allocation independently and show partial settlement accurately.

Acceptance tests:
- Client-supplied amounts are ignored or rejected.
- Duplicate requests and replayed submissions create no duplicate payout intent.
- A timeout cannot trigger a blind second transfer.
- An unverified webhook, wrong amount, wrong currency, or wrong beneficiary cannot mark a payout paid.
- A partial multi-merchant settlement is never displayed as fully settled.

## Layer 8 — AI safety and fraud detection

Required controls:
- AI may summarize, explain, and flag; it must not possess provider credentials or directly execute transfers.
- AI output is untrusted input. It cannot override deterministic authorization rules, amount calculation, beneficiary selection, limits, or approval requirements.
- Detect unusual frequency, amount, beneficiary changes, repeated failures, access anomalies, and duplicate patterns.
- Route high-risk events to a human review queue with clear reason codes.
- Avoid automatic punitive account action based only on an opaque AI score; provide review and appeal paths.
- Keep AI prompts free of full account numbers, secrets, and unnecessary personal data.

Acceptance tests:
- Prompt injection or malicious text in an order cannot change payout rules.
- AI output cannot authorize a transfer or alter a beneficiary.
- A risk flag pauses or queues a request according to deterministic policy.
- Fraud signals and human decisions are auditable.

## Layer 9 — Monitoring, audit, and recovery

Required controls:
- Maintain append-only, access-controlled audit events for authentication, role changes, beneficiary changes, payout decisions, provider events, and emergency actions.
- Sanitize logs and use correlation IDs to connect order, allocation, request, and provider records.
- Alert on repeated authentication failures, privilege changes, beneficiary edits, unusual payout activity, webhook failures, and provider outages.
- Reconcile internal payout records with provider status/statement data at least daily during a pilot.
- Maintain encrypted backups and a tested restoration process.
- Define incident severity, escalation contacts, evidence preservation, recovery objectives, and user notification procedures.

Acceptance tests:
- Ordinary admins cannot edit or delete audit events through application APIs.
- Duplicate provider events are recorded safely and processed once.
- Reconciliation identifies missing, mismatched, reversed, and unknown transactions.
- A documented restore exercise can recover required records.

## Layer 10 — Emergency containment and operational governance

Required controls:
- Provide a global AI Pay kill switch that blocks new payout submissions without deleting or rewriting existing records.
- Provide scoped freezes for an agent, merchant, beneficiary, or provider.
- Revoke sessions and rotate affected credentials after suspected compromise.
- Stop new provider submissions during provider outage or signature-verification failure.
- Preserve uncertain transactions for reconciliation; never clear them by marking them failed or paid without evidence.
- Require an incident review before resuming payment execution.
- Keep provider onboarding, legal/compliance review, banking mandates, and secret custody with an authorized adult business representative.

Acceptance tests:
- Global pause blocks all new payout submissions.
- Scoped freeze blocks only the targeted actor or beneficiary.
- Emergency actions are audited and notify designated administrators.
- Resuming after an incident requires an authorized review.

## AI Pay Security Center

Ultimate Admin should have a read-only security overview plus tightly controlled emergency actions.

Recommended sections:
1. Security Overview — current posture, open critical findings, last checks.
2. Identity & Access — login alerts, privileged accounts, session revocation.
3. Beneficiary Protection — active, pending, rejected, and suspended versions.
4. Transaction Protection — blocked duplicates, limit checks, pending confirmations.
5. Fraud & Risk — flagged events, reason codes, review outcomes.
6. Audit Trail — searchable, append-only security and payment events.
7. Provider Health — webhook verification, outages, reconciliation status.
8. Emergency Controls — global pause and scoped freezes.

Each layer should display one of: Not implemented, Implemented — unverified, Tested, or Degraded. Do not show a green/secure status merely because a setting exists. Record the test date, test version, and evidence reference.

## Release gates

AI Pay must remain non-live until all of the following are true:
- The security controls required for the selected release phase are implemented and tested.
- An independent security review has addressed critical and high-severity findings.
- Provider onboarding, business eligibility, funds flow, mandates, limits, and settlement responsibilities are approved by the provider and authorized business representative.
- Secrets are stored server-side in a managed secret store or protected environment configuration.
- Signed webhooks, idempotency, status lookup, and reconciliation pass sandbox tests.
- Backup restoration and incident response have been exercised.
- A controlled pilot has explicit limits, monitoring, and human oversight.

## Implementation sequence

1. Establish automated tests and inspect existing authentication/session behavior.
2. Implement common security middleware and route-level authorization without breaking existing app flows.
3. Implement versioned beneficiary storage and immutable audit events.
4. Implement non-live AI Pay request validation and idempotency.
5. Add security monitoring and the Security Center read model.
6. Run dependency scans, integration tests, abuse tests, and independent penetration testing.
7. Only then consider provider integration, which remains disabled by default.

## Important limitation

This document is a target standard, not a security certification. A control is complete only after code implementation, automated tests, review, and operational verification.

## Implementation progress — 2026-12-30

The following initial application controls have now been added on the AI Pay foundation branch:

- A shared security module at `lib/ai-pay-security.js`.
- Common response security headers, removal of the Express fingerprint header, and production HSTS when the request is HTTPS.
- Same-origin validation for browser state-changing requests, with an explicit `COC_ALLOWED_ORIGINS` allowlist for approved cross-origin deployments.
- Eight-hour server-side session expiry and removal of expired sessions when used. Existing in-memory sessions receive a bounded lifetime on first use after this update.
- Separate staff and student login throttles, including per-account/connection and per-connection limits.
- Student registration throttling.
- Automated unit tests for session expiry, legacy-session expiry, rate-limit windows and isolation, cookie parsing, and same-origin enforcement.
- A GitHub Actions workflow that runs server syntax checks and `npm test`.

### Not yet implemented or verified

- Multi-instance/distributed rate limiting; current rate-limit buckets are process-local and must move to shared storage before horizontal scaling.
- Persistent, database-backed session storage and centralized session revocation.
- Multi-factor authentication and privileged-action step-up authentication.
- A full Content Security Policy with nonces/hashes; the current policy intentionally avoids blocking existing inline dashboard scripts.
- Versioned merchant beneficiary storage and the AI Pay request/payout state machine.
- A user-facing Ultimate Admin Security Center.
- Independent penetration testing.

GitHub Actions was queued after the commits at the time of this update; do not treat tests as passed until the workflow reports a successful conclusion.


## AI Pay non-live core and schema foundation (2026-12-30)

The branch now includes `lib/ai-pay-core.js` and tests for a deterministic, provider-independent eligibility evaluator. It checks assigned-agent ownership, confirmed collection, order state, merchant allocation identity, active approved beneficiary status and merchant match, beneficiary fingerprint match, server-derived allocation amount, and duplicate active allocation requests. It can create a request record that explicitly has `liveTransferEnabled: false`, and it enforces an explicit state-transition graph.

The proposed database migration `migrations/20261230_ai_pay_foundation.sql` defines versioned merchant beneficiaries, payout request intents, provider status records, and append-only audit events. Database uniqueness constraints protect active beneficiary versions, idempotency keys, and open allocation requests.

These are foundation artifacts only. The migration has not been applied, the core is not wired into Express routes or dashboards, and no live transfer path exists. Do not interpret schema or unit-test source as proof of production security. The current legacy merchant-account storage must be migrated without disabling an existing approved account. See `docs/AI_PAY_IMPLEMENTATION_STATUS.md` for the remaining implementation and review gates.
