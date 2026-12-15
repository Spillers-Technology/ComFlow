# Changelog

All notable changes to ComFlow are documented in this file. Reconstructed from
`git log` and the repository's release tags; entries before v2.0.0 (the pivot
to a voicemail regulator) are summarized rather than itemized, since that
period was prototype work under a different product concept.

This is the sole changelog source for ComFlow; there are no separate
per-version `docs/releases/` notes.

## [Unreleased]

## [4.1.1-rc.3] - 2026-12-15

Use this build for isolated testing in place of rc.2. The stable release remains 4.1.0. The [hosted pilot acceptance checks](docs/roadmaps/hosted-self-service.md) remain open. Keep live carrier traffic, public signup and billing disabled. Back up the database and retain the prior image and matching data snapshot before testing.

- Refresh the XML parser, MCP HTTP dependencies, validation and workspace tooling after the 4.1.1-rc.2 review.
- Upgrade Nodemailer to 10.6.7 and use its bundled types. Check notification addresses before enabling email. Separate recipients with commas and use one mailbox per address. Verify delivery to a test inbox before sending customer notifications.

## [4.1.1-rc.2] - 2026-12-15

This candidate is for isolated testing. The stable release remains 4.1.0. Back up the database before upgrading and test against a copy. Keep public signup, live billing and carrier traffic disabled. Run one scheduler. Restore the original database snapshot and release image together if the trial fails.

### Changes since rc.1

- Run the development and release images on Node 22 and include the MCP workspace manifest during dependency installation. Rebuild images and refresh cached dependency volumes to replace native SQLite bindings.
- Refresh React Router, Express, the MCP SDK and Nodemailer within their existing major versions.
- Add customer number routing and subscription controls. Restrict platform settings to owners and validate inbound webhook input.
- Patch Vite to 7.3.8 for CVE-2026-140097 and limit frontend development access to host loopback, including Docker Compose.
- Reserve included inbound voicemail seconds across a hosted subscription's numbers. Use prepaid wallet funds for new calls after those seconds run out and report usage by number.
- Require an authenticated fixture adapter and an attributed recording for hosted intake. Shared baresip media stays disabled pending carrier acceptance.

### Before production use

Verify tenant separation, owner assignments, inbound attribution, cancellation through renewal and final billing reconciliation. Complete the [hosted pilot acceptance checks](docs/roadmaps/hosted-self-service.md) before connecting live services. Validate startup, sign-in, notification delivery and graceful shutdown in the published image.

## [4.1.1-rc.1] - 2026-12-05

This release candidate is available through its versioned container tags. Test hosted upgrades against a copy of the database and keep public signup and carrier traffic disabled while checking existing platform owner assignments. Run a single scheduler during the upgrade.

### Fixed

- Hosted tenants require approval from a platform owner to schedule and dial outbound calls. The scheduler rechecks approval after audio preparation, and revocation retires jobs queued under the earlier grant.
- Scheduled calls enforce tenant ownership for message and question audio prompts before queuing and again before playback. Saved text still works when a previously approved prompt has been deleted.
- OpenAI voicemail extraction no longer fails when the model returns an
  `intent`/`urgency` outside the allowed set (e.g. `callback_request`): the
  allowed values are listed in the prompt and off-list values are coerced to
  `unknown`. Previously the whole extraction (and the admin "Test LLM" check)
  failed for that call.

### Packaging

- The application and the optional baresip SIP edge are both built as versioned container images. The SIP edge package requires registry access from Spillers Technology.

## [4.1.0] - 2026-10-30

> **Before deploying over an existing database:** this release adds unique indexes on
> `tenant_billing.stripe_customer_id` and `subscription_id`, and the server will not start if
> two tenants share either. Check first; this should return no rows:
> `SELECT stripe_customer_id, COUNT(*) FROM tenant_billing WHERE stripe_customer_id IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1;`
> Do not enable `COMFLOW_BILLING_PROVIDER=stripe` with a real Solo price until the call path honours
> subscriptions (M2): a subscriber with an empty wallet can get a number that cannot take calls.

Changes since v4.0.0:

- Fixed a graceful-shutdown bug: services and the SQLite connection now drain
  cleanly on shutdown instead of terminating abruptly.
- Remediated `npm audit` findings across the dependency tree.
- Typed baresip `ctrl_tcp` control events safely instead of loosely.
- Split and landed the reviewable parts of the draft PR #11 work; removed
  leftover prototype code.
- Subscription lifecycle (hosted self-service M1/Unit 2): recurring Stripe
  Checkout for the Solo plan, webhook-driven state, cancel/reactivate, a
  reconcile repair path and a 7-day past-due grace. An active subscription
  grants a DID without wallet balance; calls and usage still check the wallet
  (M2). Startup now requires unique Stripe customer and subscription ids.
- Marked shipped self-serve onboarding roadmap items ("Verified self-serve
  signup", "Guided call forwarding") `Done` on the landing page, and published
  the hosted self-service roadmap doc.
- Documented the current release version in the README.
- Added `LICENSE` (MIT), `license` fields to `package.json` across all
  workspaces, and a `CHANGELOG.md` (this file); aligned README/landing-page/
  `CONTRIBUTING.md` licensing language with the MIT decision.

## [4.0.0] - 2026-07-19

- Added self-registration: public signup, email verification, and an
  atomically-created finite `solo` tenant with its own admin.
- Added on-the-fly DID provisioning, QR-code and tap-to-dial guided call
  forwarding, and hosted fraud controls (spend ceilings, dispute suspension,
  alerts) for the self-service signup path.
- Changed `:latest` container publishing to fire only on release tags, not
  every push to `main`.
- Added a contributor on-ramp to the README and a screenshot lightbox to the
  landing page.
- Linked the landing page back to spillerstech.us and added an `og:url` /
  Spillers Technology footer credit.

## [3.0.0] - 2026-06-29

- Added multi-tenant SaaS support: a hard `tenant_id` boundary isolating each
  customer's users, mailboxes, DIDs, and voicemails.
- Added on-the-fly DID provisioning via a SIP trunk provider (VoIP.ms).
- Added usage metering, per-tenant plan limits, and trunk concurrency caps.
- Added Stripe prepaid-wallet billing, including an idempotent sweep to charge
  DID monthly rental against the wallet.
- Added the multi-tenant SaaS frontend surfaces (owner Tenants page, plan/
  limit management).
- Added operator runbooks and scripts for onboarding team accounts and paid
  forward-to users.
- Refreshed documentation for multi-tenant, DIDs, wallet, and the hosted
  pitch.

## [2.3.0] - 2026-06-27

- Release tag only; consolidates the SSO/RBAC work below ahead of the 3.0.0
  multi-tenant milestone.

## [2.2.0] - 2026-06-27

- Added SSO (OIDC/SAML), RBAC teams/groups, and multi-mailbox routing.

## [2.1.0] - 2026-06-27

- Added a production container image and a GHCR publish workflow; linked the
  GHCR package to the repository and fixed the publish token/permissions.
- Rewrote the landing site for the voicemail-regulator pivot.
- Published images under the Spillers Technology GHCR namespace.

## [2.0.0] - 2026-06-27

- Pivoted ComFlow from its original phone-agent prototype to a voicemail
  regulator: receive, transcribe/structure, present for human review, and
  integrate — deliberately not an AI receptionist that fakes a conversation.

## Pre-2.0.0 (2025-06 - 2026-04)

Early prototype work exploring a conversational phone-answering agent
(SIP registration, Whisper transcription, an early wireframe UI, and several
rework/refactor passes) before the 2.0.0 pivot to the current voicemail
regulator concept. Not independently versioned or released.
