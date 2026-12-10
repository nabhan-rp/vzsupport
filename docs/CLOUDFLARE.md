# Cloudflare setup

The support service is one Worker deployed independently from the VZ portal. It uses D1 for tickets, Access for staff authentication, and Turnstile for public ticket intake.

For the portal-side request contract, exact CORS/origin values, preview-host cautions, and success/error handling, see [Connect the vz.gay portal](./PORTAL-INTEGRATION.md). The portal project is separate; these Worker setup steps do not build or publish it.

## 1. Create your Cloudflare resources

From the repository root, authenticate Wrangler and create new resources in your own Cloudflare account:

```sh
npx wrangler login
npx wrangler d1 create vz_support_db
```

Copy the ID returned by Cloudflare into the `d1_databases` section of `apps/support-worker/wrangler.jsonc`. Replace its `REPLACE_WITH_...` placeholder. Never reuse IDs from the upstream CRM clone.

For a new database, apply the schema:

```sh
npm run db:apply:support
```

For an existing database, apply the additive reporter-identity migration once instead. Run it before deploying the Worker version that reads the new columns:

```sh
npm run db:migrate:support
```

## 2. Configure staff authentication

Create a Cloudflare Access self-hosted application with staff-only destinations for `support.vz.gay/admin*`, `support.vz.gay/api/tickets`, and `support.vz.gay/api/tickets/*`, and an **Allow** policy limited to VZ support staff. Cover both the technician page and its staff APIs (including `/api/tickets/<id>/close`); protecting only `/admin*` does not cover API requests. Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc` to the team hostname and the Access application audience tag. The Worker validates the assertion signature, issuer, audience, expiry, and email claim; missing configuration fails closed.

The public customer portal and status lookup must remain reachable without an interactive staff login. Create specific Access path rules/applications for `support.vz.gay/`, `support.vz.gay/api/public/tickets`, and `support.vz.gay/api/public/tickets/status`, and set the policy **Action** to **Bypass** with the **Everyone** rule. An **Allow** policy with **Everyone** is not public access: it still requires users to authenticate through Cloudflare Access, which blocks anonymous browser submissions and can prevent the Worker from receiving the CORS preflight or POST. Keep the Technician Console and staff API destinations restricted to staff; do not bypass `/admin` or staff API routes. Confirm the public routes are not intercepted by an overlapping Access application. The intake route remains protected by Worker CORS, validation, and server-side Turnstile even when Access login is bypassed. The status route requires both ticket reference and reporter email; add Cloudflare rate limiting to reduce enumeration attempts.

## 3. Configure public intake protection

Create a Turnstile widget and allow `support.vz.gay` for the customer portal here, along with each hostname used by the separate VZ portal form. Copy that widget's **site key (public key)** into the `data-sitekey` attribute on the support page and configure the same public key in the separate VZ portal form. The site key must actually be installed in the page/widget; adding hostnames to an allowlist alone does not render or configure a Turnstile widget. The site key is public and may be included in browser code.

The Turnstile hostname allowlist accepts a root hostname such as `vz.gay` for that hostname and all of its subdomains; do not enter `*.vz.gay` in Turnstile because wildcard characters are not supported there. The Worker uses the same root-domain convention in its comma-separated `TURNSTILE_EXPECTED_HOSTNAMES` and `PUBLIC_FORM_ORIGINS` variables: a configured `vz.gay` / `https://vz.gay` accepts the apex and its subdomains, including `desk.vz.gay`, `links.vz.gay`, `mail.vz.gay`, and `green.vz.gay`. For Worker CORS, inherited subdomain origins must use HTTPS. Use this broad setting only when every subdomain is trusted to submit tickets; otherwise list individual hostnames and origins.

These are non-secret Worker variables in `wrangler.jsonc` (or **Workers & Pages → vzsupport → Settings → Variables and Secrets → Variables**). The checked-in defaults use the root domain. Store the widget's separate **secret key** only as the Worker secret below; the Worker uses it for server-side Siteverify and it must never be placed in site HTML or browser code.

Store the Turnstile secret as a Worker secret:

```sh
npx wrangler secret put TURNSTILE_SECRET_KEY --config apps/support-worker/wrangler.jsonc
```

The Worker accepts only JSON POSTs from the configured `Origin`, limits request size, validates ticket fields, verifies Turnstile server-side, and checks the verification hostname. Add a Cloudflare rate-limiting rule for `POST /api/public/tickets` as an additional anti-abuse layer.

The portal integration prompt documents the request and response shape. A successful response is `201`:

```json
{
  "ok": true,
  "ticket": {
    "id": 42,
    "reference": "VZ-2026-000042"
  }
}
```

## 4. Configure optional VZ Account login and dashboard summary

The public portal remains usable without signing in. The optional OIDC client is `vzsupport`, with the registered callback `https://support.vz.gay/auth/callback` and scopes `openid profile email`. The Worker uses authorization-code flow with PKCE S256, validates the ES256 ID-token signature against the issuer JWKS, and checks issuer, audience, expiry, nonce, and verified email before issuing an encrypted HttpOnly session cookie. OAuth credentials and session tokens are never stored in browser storage.

Set two independent Worker secrets. Use strong, randomly generated values and configure the same `INTERNAL_RPC_SECRET` on the `vzdashboard` Worker. Do not put either value in `wrangler.jsonc` or commit `.dev.vars`:

```sh
npx wrangler secret put OIDC_SESSION_SECRET --config apps/support-worker/wrangler.jsonc
npx wrangler secret put INTERNAL_RPC_SECRET --config apps/support-worker/wrangler.jsonc
```

The dashboard calls `GET /internal/v1/user-summary?serviceId=support&domain=support.vz.gay` through its `VZSUPPORT` service binding and forwards the four `X-VZ-*` identity headers. The route rejects incorrect secrets and runs only a parameterized SELECT. Register/configure the matching `VZSUPPORT` binding in the dashboard Worker when that service is ready to deploy.

For local development, put these names in the ignored `apps/support-worker/.dev.vars` file. OIDC callback testing requires the production callback hostname to be available; automated tests mock the accounts issuer.

## 5. Bind domain and deploy

The Wrangler config declares `support.vz.gay` as a custom domain. Ensure the zone is active in the same Cloudflare account, then run:

```sh
npm run check
npm run deploy:support
```

If custom-domain provisioning is not available yet, use the generated `workers.dev` hostname for a staging deployment and update the public API URL/origins in the separate portal project only after the custom domain is ready.

## Local development notes

- `npm run dev:support` starts Wrangler locally; D1 local state is managed by Wrangler.
- The public customer portal and public ticket endpoints do not require an Access JWT. `/admin`, `/api/tickets`, and `/api/tickets/:id/close` do. For end-to-end staff testing, deploy behind the configured Access application rather than adding an authentication bypass to production code.
- The public ticket endpoint returns clear client errors for invalid input and `503` when required bindings/secrets are not configured.
- The Worker currently stores ticket text and contact details in D1. Configure retention, backups, and access policies appropriate for support data before production use.
