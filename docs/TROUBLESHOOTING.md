# Troubleshooting

## Turnstile succeeds, but submission says "Failed to fetch"

Check the browser Network panel for the request to `/api/public/tickets`:

- If `OPTIONS` returns a Cloudflare 403 HTML page without `Access-Control-Allow-Origin`, or `POST` redirects to a `*.cloudflareaccess.com/cdn-cgi/access/login` URL, Cloudflare Access is intercepting the public endpoint before the Worker handles it. The Worker cannot call Turnstile Siteverify in this case.
- In the `VZ Support Public Intake` Access application, set the policy **Action** to **Bypass** with **Everyone** for `support.vz.gay/api/public/tickets` and `support.vz.gay/api/public/tickets/status`; apply the same Bypass behavior to `support.vz.gay/` if the support homepage is protected. A policy set to **Allow** with **Everyone** still requires an Access login; changing its rule to Everyone alone does not make an endpoint anonymous. Keep `/admin` and staff API routes protected by staff-only Access policies, and check that no overlapping Access application captures the public paths. The dashboard screenshot shows the Technician Console destination as `/admin*`; also verify that `/api/tickets` and `/api/tickets/<id>/close` are covered by staff-only Access, since the Worker requires an Access assertion for those APIs.
- Verify `OPTIONS /api/public/tickets` returns `204` with the expected `Access-Control-Allow-Origin`. To confirm the POST reaches the Worker without creating a ticket, send `{}` as JSON with an allowed `Origin`; the Worker should return a JSON `400` validation error, not an Access redirect. Do not test this by submitting a real form with a valid Turnstile token. Only investigate Turnstile secret, hostname, or token failures after the request reaches the Worker; those failures return an API response rather than an Access login redirect.

## Browser reports a CORS or network error

1. Inspect the browser’s actual page origin, including scheme, `www`/apex host, preview host, and port.
2. Confirm the origin is present in `PUBLIC_FORM_ORIGINS` as an exact origin (scheme + host, no path or trailing slash), or is an HTTPS subdomain of a configured root domain.
3. Confirm `OPTIONS /api/public/tickets` returns `204` with that exact `Access-Control-Allow-Origin`.
4. Confirm public `/` and the public API paths `/api/public/tickets` and `/api/public/tickets/status` are not intercepted by the staff Cloudflare Access application.
5. Confirm the portal is calling the HTTPS URL `https://support.vz.gay/api/public/tickets`.

Do not fix CORS by setting wildcard `*`.

## API returns `403`

- `Origin is not allowed`: add the exact trusted browser origin to `PUBLIC_FORM_ORIGINS`, or configure its root domain to allow the apex and subdomains. Only use the root-domain setting if all subdomains are trusted.
- `Human verification failed`: check that the user completed the widget, that the token is fresh, and that Turnstile permits the hostname returned by siteverify.
- Confirm hostname spelling in the Turnstile widget and `TURNSTILE_EXPECTED_HOSTNAMES`. The origin includes scheme; the hostname value does not.

## API returns `400`, `413`, or `415`

- `400`: check required report values, valid email, JSON formatting, and that `targetUrl` is an absolute `http://` or `https://` URL without embedded credentials.
- `413`: shorten the submitted content; the Worker has a 16 KiB request-body cap and the report body has a 10,000-character cap.
- `415`: send `Content-Type: application/json`.

## API returns `503`

- `Ticket database is not configured`: check the D1 binding name `SUPPORT_DB` and Worker deployment.
- `Public ticket verification is not configured`: add the Turnstile **secret key** as the `TURNSTILE_SECRET_KEY` Worker secret and configure `TURNSTILE_EXPECTED_HOSTNAMES`. The Turnstile **site key (public key)** is separate: configure it in the page's widget `data-sitekey`; adding allowed hostnames does not install the widget/site key. A missing or incorrect site key typically prevents the widget from loading or issuing a token, while this API 503 means the server-side verification configuration is missing.
- `Staff access is not configured`: set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` before using staff routes.
- Confirm the D1 schema was applied to the same database ID bound to this Worker.

If the Turnstile widget is missing, fails to load, or cannot complete a challenge, verify that the page uses the **site key** from the intended Turnstile widget and that the widget allows the page's hostname. The Worker page currently embeds its public site key in `data-sitekey`; configure the separate portal project's widget with its site key as well. Never put the secret key in browser code.

## Ticket submission returns `500` and Worker logs show a D1 insert failure

If `PRAGMA table_info(tickets);` returns no rows in the D1 database bound to `SUPPORT_DB`, the `tickets` table has not been created there. The Worker can verify Turnstile successfully but fails when it tries to insert the ticket.

In that database's D1 Console, apply the schema from [`apps/support-worker/schema.sql`](../apps/support-worker/schema.sql). If entering it manually, run these statements:

```sql
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_name TEXT NOT NULL,
  reporter_email TEXT,
  category TEXT,
  target_url TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tickets_created_at
  ON tickets (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tickets_status_created_at
  ON tickets (status, created_at DESC);
```

Run each statement separately if the Console does not accept a multi-statement query. Then rerun `PRAGMA table_info(tickets);` and confirm it lists the ticket columns before retrying the form. `IF NOT EXISTS` makes these statements safe to re-run; do not drop or recreate an existing table.

## Staff console loops to login or returns `401`

1. Confirm `/admin` and staff API paths are covered by the intended Access application and policy. The customer portal at `/` and public API paths should not require an interactive Access login.
2. Confirm the Access assertion is present as `cf-access-jwt-assertion` after login.
3. Check `ACCESS_TEAM_DOMAIN` matches the issuer host (team domain only; no `https://` or path).
4. Check `ACCESS_AUD` matches the audience configured for this exact Access application.
5. Check system clock/expiry and do not cache Access-protected HTML or API responses in an intermediary.
6. If the API reports an invalid signature, verify that the Worker can reach the Access certificate endpoint and that token signing configuration is current.

The Worker intentionally fails closed when Access configuration is missing or invalid.

## Ticket request succeeds but the portal does not show success

- Inspect the response status and JSON shape. The portal should require `201` and a non-empty `ticket.reference`.
- Ensure the form is not expecting an older response such as `{ "ok": true }`; the public API returns `{ "ok": true, "ticket": { "id", "reference" } }`.
- Do not create a synthetic local ticket ID as a fallback. Keep the form data and show a retry/error state instead.
- Local browser history is not a status API; it stores only a reference after a confirmed successful creation.
- Public status lookup requires the same email used when creating the ticket. It returns 404 for an incorrect reference/email pair and shows the ticket status, category, subject, and creation time on a match.

## Worker deployment or schema command fails

- Confirm Wrangler is authenticated to the intended Cloudflare account.
- Confirm the D1 database name and binding are `vz_support_db` and `SUPPORT_DB`.
- Confirm the placeholder ID in `wrangler.jsonc` has been replaced with a real ID from your account.
- Apply `apps/support-worker/schema.sql` to the correct environment (`--local` for local development, `--remote` for production).
- Review `npm run check` and Wrangler dry-run output before deploying. Never paste account tokens or secrets into issues or logs.

## A ticket was created but no one was notified

That is expected in the current implementation: email notifications, inbound replies, attachments, and an SLA workflow are not implemented. Staff must review the protected technician console until those features are deliberately designed and added.
