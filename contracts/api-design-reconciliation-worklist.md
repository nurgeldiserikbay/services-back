# API design/runtime reconciliation worklist

Source: `contracts/api-design-gap-baseline.json`. Static inventory: 65 design, 72 runtime, 29 shared, 36 design-only, 43 runtime-only. No route is declared equivalent or implemented solely on this basis. Production flags remain unchanged.

## Candidate replacements requiring DTO, authorization and semantic review

| Design | Runtime candidate | Status |
|---|---|---|
| `GET /me/requests` | `GET /account/requests` | Candidate only |
| `POST /requests` | `POST /account/requests` | Candidate only |
| `POST /requests/{id}/complete` | `POST /account/requests/{id}/complete` | Candidate only |
| `POST /auth/challenges` | `POST /auth/private/account/challenges` | Candidate only |
| `POST /auth/challenges/{id}/verify` | `POST /auth/private/account/verify` | Candidate only |
| `POST /service-offers` | `POST /me/professional-profiles/{id}/offers; POST /me/organizations/{id}/offers` | Candidate only |
| `PATCH /service-offers/{id}` | `PATCH /me/professional-profiles/{id}/offers/{offerId}; PATCH /me/organizations/{id}/offers/{offerId}` | Candidate only |
| `POST /me/professional-profiles/{id}/lifecycle` | `POST /me/professional-profiles/{id}/publish` | Candidate only |

## Other design-only routes requiring implementation or approved deferral

- [ ] `DELETE /me/saved-items/{id}`
- [ ] `GET /geo/suggestion`
- [ ] `GET /me/availability-allocations`
- [ ] `GET /me/reliability`
- [ ] `GET /me/saved-items`
- [ ] `GET /organizations/{id}/professionals/{profile_id}`
- [ ] `GET /public-availability`
- [ ] `GET /requests/{id}/cancellation-preview`
- [ ] `GET /sellers/{kind}/{id}/reliability`
- [ ] `GET /service-offers/{id}/cancellation-policy`
- [ ] `PATCH /requests/{id}/schedule`
- [ ] `POST /admin/no-show-claims/{claimId}/decision`
- [ ] `POST /auth/logout-all`
- [ ] `POST /auth/refresh`
- [ ] `POST /experiences/{id}/reviews`
- [ ] `POST /guest-requests/recovery/challenges`
- [ ] `POST /guest-requests/recovery/challenges/{id}/verify`
- [ ] `POST /guest-requests/recovery/requests/{id}/session`
- [ ] `POST /me/saved-items`
- [ ] `POST /organizations`
- [ ] `POST /organizations/{id}/affiliation-invites`
- [ ] `POST /reliability-events/{id}/appeal`
- [ ] `POST /requests/{id}/no-show-claims`
- [ ] `POST /requests/{id}/no-show-claims/{claimId}/response`
- [ ] `PUT /me/availability-allocations`
- [ ] `PUT /organizations/{id}/professionals/{profile_id}/view`
- [ ] `PUT /professional-profiles/{id}/company-views/{organization_id}/permissions`
- [ ] `PUT /service-offers/{id}/cancellation-policy`

## Runtime-only routes requiring design contract review

- [ ] `DELETE /auth/sessions/{id}`
- [ ] `GET /account/requests`
- [ ] `GET /admin/moderation/cases`
- [ ] `GET /admin/moderation/cases/{id}/offer-detail`
- [ ] `GET /health`
- [ ] `GET /me/organizations`
- [ ] `GET /me/organizations/{id}/offers`
- [ ] `GET /me/organizations/{id}/offers/{offerId}/moderation-status`
- [ ] `GET /me/professional-profiles/{id}/appealable-rejection`
- [ ] `GET /me/professional-profiles/{id}/offers`
- [ ] `GET /me/professional-profiles/{id}/offers/{offerId}/moderation-status`
- [ ] `GET /me/professional-profiles/{id}/preview`
- [ ] `GET /requests/{id}/schedule-proposals/active`
- [ ] `GET /sellers/{kind}/{id}/reviews`
- [ ] `PATCH /me/organizations/{id}/offers/{offerId}`
- [ ] `PATCH /me/professional-profiles/{id}/offers/{offerId}`
- [ ] `POST /account/requests`
- [ ] `POST /account/requests/{id}/complete`
- [ ] `POST /account/requests/{id}/reviews`
- [ ] `POST /admin/moderation/cases/{id}/decision`
- [ ] `POST /admin/moderation/reviews/{id}/decision`
- [ ] `POST /admin/moderation/cases/{id}/offer-advance`
- [ ] `POST /admin/moderation/cases/{id}/offer-decision`
- [ ] `POST /admin/session/logout`
- [ ] `POST /auth/private/account/challenges`
- [ ] `POST /auth/private/account/verify`
- [ ] `POST /guest-requests/{id}/completion/challenges`
- [ ] `POST /guest-requests/{id}/completion/challenges/{challengeId}/verify`
- [ ] `POST /guest-requests/{id}/completion/confirm`
- [ ] `POST /me/organizations/{id}/offers`
- [ ] `POST /me/organizations/{id}/offers/{offerId}/archive`
- [ ] `POST /me/organizations/{id}/offers/{offerId}/pause`
- [ ] `POST /me/organizations/{id}/offers/{offerId}/publish`
- [ ] `POST /me/organizations/{id}/offers/{offerId}/resume`
- [ ] `POST /me/organizations/{id}/offers/{offerId}/submit-moderation`
- [ ] `POST /me/professional-profiles/{id}/appeals`
- [ ] `POST /me/professional-profiles/{id}/offers`
- [ ] `POST /me/professional-profiles/{id}/offers/{offerId}/archive`
- [ ] `POST /me/professional-profiles/{id}/offers/{offerId}/pause`
- [ ] `POST /me/professional-profiles/{id}/offers/{offerId}/publish`
- [ ] `POST /me/professional-profiles/{id}/offers/{offerId}/resume`
- [ ] `POST /me/professional-profiles/{id}/offers/{offerId}/submit-moderation`
- [ ] `POST /me/professional-profiles/{id}/publish`

## Closure criteria

For each entry, record an approved disposition (equivalent, intentional divergence, missing implementation, deferred), request/response schema, actor/scope, feature flag, error contract and executable evidence. No removal from baseline without updated design and review. Candidate replacements are not approved migrations.

## Source-verified candidate review — 2026-12-03

| Design operation | Runtime contract observed | Remaining decision |
|---|---|---|
| Create registered request | `src/modules/identity/account-customer-request-create.controller.ts`: POST /account/requests, 201, bearer, validated Idempotency-Key and guest-request-shaped body, default-off SERVICES_ENABLE_REGISTERED_REQUEST_CREATE_HTTP; delegates createOwnRequest. HTTP/DB test: test/account-customer-request-create-http-db.test.ts. | Compare design DTO, actor semantics and receipt; approve private BFF exposure. |
| Customer completion | `src/modules/identity/account-customer-completion.controller.ts`: POST /account/requests/{id}/complete, 200, bearer, UUID, strong positive quoted If-Match, exactly empty JSON object; delegates completeOwnRequest. HTTP/DB test: test/account-customer-completion-http-db.test.ts. | Compare design lifecycle, error and version semantics; no equivalence presumed. |
| Account OTP verification | `src/modules/identity/account-login-private.controller.ts`: POST /auth/private/account/verify, 200, private access key, challenge_id UUID, EMAIL/SMS, six-digit code, optional paired terms/privacy versions; response session_token and expires_in_seconds is server-only. | Intentional candidate boundary divergence; never expose token to browser. Confirm design OTP and consent semantics before approval. |

These three candidates are source-verified, not approved replacements. No feature flags or baseline counts changed. Historical test paths are identified, not newly executed in this review.

### Additional source-verified candidates — 2026-12-03

| Design operation | Runtime boundary observed | Remaining decision |
|---|---|---|
| GET /me/requests | GET /account/requests in account-customer-requests.controller.ts; bearer only, cursor, ownRequests, invalid cursor 400, private no-store/noindex. | Confirm whether design includes seller or guest inventory; no implicit equivalence. |
| POST /service-offers | POST /me/professional-profiles/{id}/offers and POST /me/organizations/{id}/offers; bearer and Idempotency-Key, independent PROFESSIONAL_OFFER_CREATION and ORGANIZATION_OFFER_CREATION flags with SERVICES_ENABLE_ prefix, draft-only service commands. | Approve ownership-specific paths and compare input/receipt schemas. |
| PATCH /service-offers/{id} | PATCH under both ownership-specific offer paths; bearer and If-Match, independent PROFESSIONAL_OFFER_EDITING and ORGANIZATION_OFFER_EDITING flags with SERVICES_ENABLE_ prefix. | Compare editable fields, conflict and version semantics; verify role restrictions. |
| POST /me/professional-profiles/{id}/lifecycle | POST /me/professional-profiles/{id}/publish; bearer, If-Match, body, SERVICES_ENABLE_PROFILE_PUBLISH flag. | Publish is only a subset candidate; other lifecycle transitions cannot be marked implemented by this route. |

All three controllers are registered in AccountBearerSessionModule. Their offer inventory, moderation-status, intake, publish/resume, pause/archive, profile preview and appeals routes remain explicit runtime-only contract-review entries; they must not be silently merged into the old generic lifecycle contract. Source: src/modules/identity/account-{customer-requests,professional-profiles,organization-offers}.controller.ts and account-bearer-session.module.ts. No tests executed or production flags changed in this documentation review.

### OTP initiation candidate — 2026-12-03

Design POST /auth/challenges maps only provisionally to POST /auth/private/account/challenges (201), registered in AccountLoginPrivateModule via AccountOtpDispatchPrivateController. The runtime requires both SERVICES_ENABLE_ACCOUNT_OTP_DISPATCH_HTTP and SERVICES_ENABLE_ACCOUNT_LOGIN_HTTP, a private ACCOUNT_LOGIN_BFF_KEY checked in constant time, and a trusted ingress-attested x-services-network-proof (maximum 160 characters). Body keys are exactly channel, contact, locale, purpose; channel EMAIL/SMS, locale kk/ru, purpose SIGN_IN/SIGN_UP. Response contains only challenge_id and expires_in_seconds; no OTP, destination, provider reference or network digest. Ingress TLS and network-proof attestation remain deployment gates; no provider is registered by default according to controller documentation. Sources: src/modules/identity/account-otp-dispatch-private.controller.ts, account-login-private-auth.ts, account-login-private.module.ts.

All eight initial candidate design routes now have controller-source evidence. This is not eight approved equivalences: lifecycle remains partial and full DTO, actor, error and design-semantic review remains open. No tests were run or production flags changed in this review.

### Registered customer review candidate — 2026-12-03

Design `POST /experiences/{id}/reviews` is only a partial candidate for runtime `POST /account/requests/{id}/reviews` (201). The runtime uses a request UUID, not an experience UUID, requires a live account bearer and default-off SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP, and derives the author and contracting seller from the completed request and confirmed experience. Input is exactly target (professional or organization), integer rating 1–5, and optional comment up to 3000 characters; receipt is id, target, status=submitted. Invalid input is 400, missing/foreign request is 404, invalid state/target or duplicate is 409, invalid/revoked session is 401. No arbitrary seller or author ID is accepted.

Evidence at backend 12cc41a6c899c65f849cd6d7ef2a894665bb16b7: account-customer-review.controller.ts, account-bearer-session.service.ts, submit-customer-review.ts; test/account-customer-completion-http-db.test.ts and test/customer-completion-db.test.ts cover default-off, owner/foreign/revoked bearer, duplicate, target isolation and published verified rating eligibility. Backend CI #47165187375 passed. Rating and public review repositories exist; repository presence alone does not establish public HTTP or frontend availability. Remaining: moderation publication and appeals, performer/location and guest policy, public HTTP wiring and visibility, BFF/browser acceptance, design DTO approval. No equivalence or acceptance checkbox is promoted and no flags are enabled.

### Public review read candidate — 2026-12-04

Default-off GET /sellers/{kind}/{id}/reviews (SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP) returns {items} with at most 20 published verified reviews for an eligible public seller, no author or experience identifiers, no-store. Unknown or nonpublic seller returns 404. Existing profile DTOs unchanged. Static inventory updated; design approval, HTTP/browser acceptance and moderation remain open. CI pending.

### Private review moderation candidate — 2026-12-04

POST /admin/moderation/reviews/{id}/decision remains default-off (SERVICES_ENABLE_PLATFORM_REVIEW_MODERATION_HTTP), private bearer/MFA/exact review scope, JSON only, browser Origin denied. Body action and expected_state; returns id and status. Start, publish and hide only; removal and appeals deferred. Transaction and append-only audit migration prepared, CI and HTTP/BFF acceptance pending. No production approval.

### Admin review queue candidate — 2026-12-04

GET /admin/moderation/reviews (SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP, default-off) returns at most 20 explicitly granted reviews, sorted by creation and UUID descending. Dedicated bearer, live MFA and current exact review grant required. Browser Origin denied. Items: id, status, rating, comment (null when anonymized), target, createdAt, canModerate (presentation hint only). No author or experience identifiers. No arbitrary scope query. Runtime-only candidate, not product approval. CI pending.

### 2026-12-04 — owner review eligibility candidate

`GET /account/requests/{id}/review-eligibility` is a runtime-only candidate (74 runtime routes, 45 runtime-only). Default-off under both customer review and eligibility flags. Live registered account bearer, owner-only request lookup, private no-store, response `{target,state}` only. Foreign or missing requests 404; invalid/revoked bearer 401. Read hint does not authorize submission; transaction independently checks experience, seller and uniqueness. Product/design approval pending.

### 2026-12-04 — registered review report intake candidate

`POST /account/reviews/{id}/reports` (75 runtime routes, 46 runtime-only). Default-off under public review and report flags; live account bearer; exact `{reason_code}`; only eligible public reviews; one report per person and review. Receipt `{id,status:'submitted'}`; no rating/state change. Abuse quotas, moderation queue integration, retention and product/API approval remain open.
