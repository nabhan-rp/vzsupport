import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";

const publicOrigin = "https://vz.gay";
const supportOrigin = "https://support.vz.gay";

function makeRequest(path, { method = "GET", headers = {}, body } = {}) {
  return new Request(`https://support.vz.gay${path}`, {
    method,
    headers,
    body,
  });
}

function makeDatabase() {
  const calls = [];
  return {
    calls,
    prepare(query) {
      return {
        bind(...values) {
          return {
            async run() {
              calls.push({ query, values });
              return { meta: { last_row_id: 42, changes: 1 } };
            },
            async all() {
              calls.push({ query, values });
              return { results: [] };
            },
            async first() {
              calls.push({ query, values });
              return null;
            },
          };
        },
      };
    },
  };
}

function makeLookupDatabase(ticket) {
  const calls = [];
  return {
    calls,
    prepare(query) {
      return {
        bind(...values) {
          return {
            async first() {
              calls.push({ query, values });
              return ticket;
            },
          };
        },
      };
    },
  };
}

async function makeAccountCookie(payload, secret) {
  const encode = (value) => Buffer.from(value).toString("base64url");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(payload))
  );
  return `${encode(iv)}.${encode(new Uint8Array(ciphertext))}`;
}

test("staff ticket APIs reject requests without Cloudflare Access", async () => {
  const response = await worker.fetch(
    makeRequest("/api/tickets"),
    {
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      ACCESS_AUD: "access-audience",
    }
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: "Cloudflare Access authentication required",
  });
});

test("staff ticket APIs verify Cloudflare Access signatures and audience", async (t) => {
  const teamDomain = `test-${crypto.randomUUID()}.cloudflareaccess.com`;
  const audience = "vz-support-test-audience";
  const keyId = "test-key";
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: keyId };
  const previousFetch = globalThis.fetch;
  let certificateSet = { jwk_public_certs: [jwk] };
  globalThis.fetch = async (input) => {
    assert.match(input, /^https:\/\/test-[\w-]+\.cloudflareaccess\.com\/cdn-cgi\/access\/certs$/);
    return Response.json(certificateSet);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const createToken = async (tokenTeamDomain) => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "RS256", kid: keyId, typ: "JWT" });
    const claims = encode({
      iss: `https://${tokenTeamDomain}`,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 60,
      email: "agent@vz.gay",
    });
    const signingInput = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      privateKey,
      new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
  };
  const makeAccessEnv = (accessTeamDomain) => ({
    ACCESS_TEAM_DOMAIN: accessTeamDomain,
    ACCESS_AUD: audience,
    SUPPORT_DB: {
      prepare() {
        return { async all() { return { results: [] }; } };
      },
    },
  });
  const token = await createToken(teamDomain);

  const validResponse = await worker.fetch(
    makeRequest("/api/tickets", {
      headers: { "cf-access-jwt-assertion": token },
    }),
    makeAccessEnv(teamDomain)
  );
  assert.equal(validResponse.status, 200);
  assert.deepEqual(await validResponse.json(), { tickets: [] });

  const adminResponse = await worker.fetch(
    makeRequest("/admin", {
      headers: { "cf-access-jwt-assertion": token },
    }),
    makeAccessEnv(teamDomain)
  );
  assert.equal(adminResponse.status, 200);
  assert.match(await adminResponse.text(), /Technician Console/);

  const signaturePart = token.slice(token.lastIndexOf(".") + 1);
  const invalidSignature = `${token.slice(0, token.lastIndexOf(".") + 1)}${signaturePart[0] === "A" ? "B" : "A"}${signaturePart.slice(1)}`;
  const rejectedResponse = await worker.fetch(
    makeRequest("/api/tickets", {
      headers: { "cf-access-jwt-assertion": invalidSignature },
    }),
    makeAccessEnv(teamDomain)
  );
  assert.equal(rejectedResponse.status, 401);

  certificateSet = { keys: [jwk] };
  const fallbackTeamDomain = `test-${crypto.randomUUID()}.cloudflareaccess.com`;
  const fallbackResponse = await worker.fetch(
    makeRequest("/api/tickets", {
      headers: {
        "cf-access-jwt-assertion": await createToken(fallbackTeamDomain),
      },
    }),
    makeAccessEnv(fallbackTeamDomain)
  );
  assert.equal(fallbackResponse.status, 200);
});

test("public homepage serves customer ticket forms and reads the ref query without Access", async () => {
  const response = await worker.fetch(makeRequest("/"), {});
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Customer Care/);
  assert.match(html, /Hubungi CS &amp; Bantuan VZ/);
  assert.match(html, /Cek Status Tiket/);
  for (const category of ["general", "account", "technical", "billing", "dmca", "phishing", "animal_eco"]) {
    assert.match(html, new RegExp(`<option value="${category}">`));
  }
  assert.match(html, /data-sitekey="0x4AAAAAAGWaOorjmzmCqhEP"/);
  assert.match(html, /data-callback="onTurnstileSuccess"/);
  assert.match(html, /URLSearchParams\(window\.location\.search\)\.get\("ref"\)/);
  assert.match(html, /reference"\)\.value = requestedReference/);
  assert.match(html, /fetch\("\/api\/public\/tickets"/);
  assert.match(html, /\/api\/public\/tickets\/status\?/);
  assert.match(html, /Masuk dengan Akun VZ/);
  assert.match(html, /https:\/\/myaccount\.vz\.gay/);
  assert.match(html, /Tiket Akun VZ/);
  assert.match(html, /data-theme-choice="light"/);
  assert.match(html, /data-theme-choice="dark"/);
  assert.match(html, /data-theme-choice="system"/);
  assert.match(html, /prefers-color-scheme: dark/);
  assert.match(html, /localStorage\.setItem\(themeStorageKey, selectedTheme\)/);
  assert.doesNotMatch(html, /Technician Console/);
});

test("optional VZ login starts OIDC authorization with PKCE S256", async (t) => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.equal(input, "https://accounts.vz.gay/.well-known/openid-configuration");
    return Response.json({
      issuer: "https://accounts.vz.gay",
      authorization_endpoint: "https://accounts.vz.gay/oauth/authorize",
      token_endpoint: "https://accounts.vz.gay/oauth/token",
      userinfo_endpoint: "https://accounts.vz.gay/oauth/userinfo",
      jwks_uri: "https://accounts.vz.gay/.well-known/jwks.json",
    });
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(makeRequest("/auth/login"), {
    OIDC_SESSION_SECRET: "test-session-secret",
  });
  const authorize = new URL(response.headers.get("Location"));
  assert.equal(response.status, 302);
  assert.equal(authorize.origin, "https://accounts.vz.gay");
  assert.equal(authorize.pathname, "/oauth/authorize");
  assert.equal(authorize.searchParams.get("client_id"), "vzsupport");
  assert.equal(authorize.searchParams.get("redirect_uri"), "https://support.vz.gay/auth/callback");
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorize.searchParams.get("code_challenge").length, 43);
  assert.match(response.headers.get("Set-Cookie"), /HttpOnly; Secure; SameSite=Lax/);
});

test("OIDC discovery falls back to verified endpoints after upstream 522", async (t) => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("upstream timeout", { status: 522 });
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(makeRequest("/auth/login"), {
    OIDC_SESSION_SECRET: "test-session-secret",
  });

  assert.equal(response.status, 302);
  const authorize = new URL(response.headers.get("Location"));
  assert.equal(authorize.origin, "https://accounts.vz.gay");
  assert.equal(authorize.pathname, "/oauth/authorize");
});

test("OIDC discovery falls back after upstream 503", async (t) => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("temporarily unavailable", { status: 503 });
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(makeRequest("/auth/login"), {
    OIDC_SESSION_SECRET: "test-session-secret",
  });

  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get("Location")).origin, "https://accounts.vz.gay");
});

test("OIDC discovery and token exchange use the vzaccounts service binding", async (t) => {
  const secret = "test-service-binding-secret";
  let boundRequests = 0;
  const env = {
    OIDC_SESSION_SECRET: secret,
    VZACCOUNTS: {
      async fetch(request) {
        boundRequests += 1;
        const url = new URL(request.url);
        if (url.pathname === "/.well-known/openid-configuration") {
          return Response.json({
            issuer: "https://accounts.vz.gay",
            authorization_endpoint: "https://accounts.vz.gay/oauth/authorize",
            token_endpoint: "https://accounts.vz.gay/oauth/token",
            userinfo_endpoint: "https://accounts.vz.gay/oauth/userinfo",
            jwks_uri: "https://accounts.vz.gay/.well-known/jwks.json",
          });
        }
        throw new Error(`Unexpected binding request: ${url.pathname}`);
      },
    },
  };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Public fetch should not be used when VZACCOUNTS is bound");
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(makeRequest("/auth/login"), env);
  assert.equal(response.status, 302);
  assert.equal(boundRequests, 1);
  assert.equal(new URL(response.headers.get("Location")).origin, "https://accounts.vz.gay");
});

test("OIDC callback reports provider status and OAuth error code", async (t) => {
  const secret = "test-account-session-secret";
  const state = "callback-state-value";
  const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  const nonce = "callback-nonce-value";
  const stateCookie = await makeAccountCookie(
    { state, verifier, nonce, exp: Math.floor(Date.now() / 1000) + 600 },
    secret
  );
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes(".well-known/openid-configuration")) {
      return Response.json({
        issuer: "https://accounts.vz.gay",
        authorization_endpoint: "https://accounts.vz.gay/oauth/authorize",
        token_endpoint: "https://accounts.vz.gay/oauth/token",
        userinfo_endpoint: "https://accounts.vz.gay/oauth/userinfo",
        jwks_uri: "https://accounts.vz.gay/.well-known/jwks.json",
      });
    }
    if (url === "https://accounts.vz.gay/oauth/token") {
      return Response.json({ error: "invalid_grant", error_description: "Code expired" }, { status: 400 });
    }
    throw new Error(`Unexpected callback request: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(
    makeRequest(`/auth/callback?code=test-code&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `vz_support_oidc_state=${stateCookie}` },
    }),
    { OIDC_SESSION_SECRET: secret }
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), "https://support.vz.gay/?login=failed");
});

test("OIDC callback verifies signed ID token and establishes an encrypted account session", async (t) => {
  const secret = "test-oidc-cookie-secret";
  const state = "callback-state-value";
  const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  const nonce = "callback-nonce-value";
  const stateCookie = await makeAccountCookie(
    { state, verifier, nonce, exp: Math.floor(Date.now() / 1000) + 600 },
    secret
  );
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "vz-oidc-test" };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const tokenHeader = encode({ alg: "ES256", kid: jwk.kid, typ: "JWT" });
  const tokenClaims = encode({
    iss: "https://accounts.vz.gay",
    sub: "vzu_callback_user",
    aud: "vzsupport",
    exp: Math.floor(Date.now() / 1000) + 600,
    nonce,
    email: "ada@vz.gay",
    email_verified: true,
  });
  const signedInput = `${tokenHeader}.${tokenClaims}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(signedInput)
  );
  const idToken = `${signedInput}.${Buffer.from(signature).toString("base64url")}`;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === "https://accounts.vz.gay/.well-known/openid-configuration") {
      return Response.json({
        issuer: "https://accounts.vz.gay",
        authorization_endpoint: "https://accounts.vz.gay/oauth/authorize",
        token_endpoint: "https://accounts.vz.gay/oauth/token",
        userinfo_endpoint: "https://accounts.vz.gay/oauth/userinfo",
        jwks_uri: "https://accounts.vz.gay/.well-known/jwks.json",
      });
    }
    if (url === "https://accounts.vz.gay/oauth/token") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("code_verifier"), verifier);
      assert.equal(form.get("redirect_uri"), "https://support.vz.gay/auth/callback");
      return Response.json({ access_token: "test-access-token", id_token: idToken });
    }
    if (url === "https://accounts.vz.gay/oauth/userinfo") {
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-access-token");
      return Response.json({
        sub: "vzu_callback_user",
        preferred_username: "ada",
        name: "Ada Lovelace",
        email: "ada@vz.gay",
      });
    }
    if (url === "https://accounts.vz.gay/.well-known/jwks.json") {
      return Response.json({ keys: [jwk] });
    }
    throw new Error(`Unexpected OIDC request: ${url}`);
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const callback = await worker.fetch(
    makeRequest(`/auth/callback?code=one-time-code&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `vz_support_oidc_state=${stateCookie}` },
    }),
    { OIDC_SESSION_SECRET: secret }
  );
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("Location"), "https://support.vz.gay/");
  const cookies = callback.headers.get("Set-Cookie");
  const sessionCookie = cookies.match(/vz_support_account=([^;,]+)/)?.[1];
  assert.ok(sessionCookie);
  assert.doesNotMatch(sessionCookie, /vzu_callback_user|ada@vz\.gay/);

  const session = await worker.fetch(
    makeRequest("/api/account/me", { headers: { Cookie: `vz_support_account=${sessionCookie}` } }),
    { OIDC_SESSION_SECRET: secret }
  );
  assert.deepEqual((await session.json()).user, {
    sub: "vzu_callback_user",
    username: "ada",
    name: "Ada Lovelace",
    email: "ada@vz.gay",
  });
});

test("account session overrides submitted identity and lists only owned tickets", async (t) => {
  const secret = "test-account-session-secret";
  const sessionCookie = await makeAccountCookie(
    {
      sub: "vzu_user_123",
      username: "ada",
      name: "Ada Lovelace",
      email: "ada@vz.gay",
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    secret
  );
  const database = makeDatabase();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ success: true, hostname: "support.vz.gay" });
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        Cookie: `vz_support_account=${sessionCookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customerName: "Impersonated name",
        reporterEmail: "attacker@example.com",
        subject: "Help request",
        body: "Please help.",
        turnstileToken: "test-token",
      }),
    }),
    {
      SUPPORT_DB: database,
      OIDC_SESSION_SECRET: secret,
      PUBLIC_FORM_ORIGINS: publicOrigin,
      TURNSTILE_SECRET_KEY: "turnstile-secret",
      TURNSTILE_EXPECTED_HOSTNAMES: "vz.gay",
    }
  );

  assert.equal(response.status, 201);
  assert.deepEqual(database.calls[0].values, [
    "Ada Lovelace",
    "ada@vz.gay",
    "vz_account",
    "vzu_user_123",
    "ada",
    "general",
    null,
    "Help request",
    "Please help.",
  ]);

  const meResponse = await worker.fetch(
    makeRequest("/api/account/me", { headers: { Cookie: `vz_support_account=${sessionCookie}` } }),
    { OIDC_SESSION_SECRET: secret }
  );
  assert.deepEqual((await meResponse.json()).user, {
    sub: "vzu_user_123",
    username: "ada",
    name: "Ada Lovelace",
    email: "ada@vz.gay",
  });

  const ticketsResponse = await worker.fetch(
    makeRequest("/api/account/tickets", { headers: { Cookie: `vz_support_account=${sessionCookie}` } }),
    { OIDC_SESSION_SECRET: secret, SUPPORT_DB: database }
  );
  assert.equal(ticketsResponse.status, 200);
  assert.match(database.calls[1].query, /WHERE vz_user_sub = \?1 OR lower\(reporter_email\) = lower\(\?2\)/);
  assert.deepEqual(database.calls[1].values, ["vzu_user_123", "ada@vz.gay"]);
});

test("internal user summary requires the secret and only performs a scoped SELECT", async () => {
  const calls = [];
  const database = {
    prepare(query) {
      return {
        bind(...values) {
          return {
            async first() {
              calls.push({ query, values });
              return { total: 3, open_count: 1, closed_count: 2, last_activity: "2026-12-09 12:34:56" };
            },
          };
        },
      };
    },
  };
  const path = "/internal/v1/user-summary?serviceId=support&domain=support.vz.gay";
  const env = { SUPPORT_DB: database, INTERNAL_RPC_SECRET: "internal-test-secret" };

  const denied = await worker.fetch(
    makeRequest(path, { headers: { "X-VZ-Internal-Secret": "wrong" } }),
    env
  );
  assert.equal(denied.status, 401);
  assert.equal(calls.length, 0);

  const response = await worker.fetch(
    makeRequest(path, {
      headers: {
        "X-VZ-Internal-Secret": env.INTERNAL_RPC_SECRET,
        "X-VZ-User-Sub": "vzu_user_123",
        "X-VZ-Legacy-Sub": "auth0|legacy-123",
        "X-VZ-User-Email": "ada@example.com",
        "X-VZ-Mail": "ada@vz.gay",
      },
    }),
    env
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    serviceId: "support",
    hasActivity: true,
    summaryId: "1 tiket bantuan terbuka · 2 selesai",
    summaryEn: "1 open support ticket · 2 closed",
    highlights: [
      { labelId: "Tiket terbuka", labelEn: "Open tickets", value: "1" },
      { labelId: "Tiket selesai", labelEn: "Closed tickets", value: "2" },
    ],
    lastActivityAt: "2026-12-09T12:34:56.000Z",
  });
  assert.match(calls[0].query, /^\s*SELECT\b/i);
  assert.doesNotMatch(calls[0].query, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER)\b/i);
  assert.deepEqual(calls[0].values, ["vzu_user_123", "ada@example.com", "ada@vz.gay"]);
});

test("technician console moved to Access-protected /admin", async () => {
  const response = await worker.fetch(
    makeRequest("/admin"),
    {
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      ACCESS_AUD: "access-audience",
    }
  );
  assert.equal(response.status, 401);

  const publicRoot = await worker.fetch(makeRequest("/"), {});
  assert.equal(publicRoot.status, 200);

  const publicAdminResponse = await worker.fetch(makeRequest("/admin"), {});
  assert.equal(publicAdminResponse.status, 503);

  const closeResponse = await worker.fetch(
    makeRequest("/api/tickets/42/close", { method: "POST" }),
    {
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      ACCESS_AUD: "access-audience",
    }
  );
  assert.equal(closeResponse.status, 401);
});

test("technician console includes clear ticket references and report metadata", async (t) => {
  const teamDomain = `test-${crypto.randomUUID()}.cloudflareaccess.com`;
  const audience = "vz-support-test-audience";
  const keyId = "admin-test-key";
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const publicJwk = {
    ...(await crypto.subtle.exportKey("jwk", publicKey)),
    kid: keyId,
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: keyId });
  const claims = encode({
    iss: `https://${teamDomain}`,
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 60,
    email: "agent@vz.gay",
  });
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(input)
  );
  const token = `${input}.${Buffer.from(signature).toString("base64url")}`;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ keys: [publicJwk] });
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(
    makeRequest("/admin", {
      headers: { "cf-access-jwt-assertion": token },
    }),
    {
      ACCESS_TEAM_DOMAIN: teamDomain,
      ACCESS_AUD: audience,
    }
  );
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /VZ-/);
  assert.match(html, /ticket\.created_at/);
  assert.match(html, /ticket\.category/);
  assert.match(html, /ticket\.customer_name/);
  assert.match(html, /ticket\.reporter_email/);
  assert.match(html, /VZ ACCOUNT/);
  assert.match(html, /PUBLIC \/ UMUM/);
  assert.match(html, /ticket\.target_url/);
  assert.match(html, /status\.toUpperCase\(\)/);
  assert.match(html, /target\.href = targetUrl\.toString\(\)/);

  const database = makeDatabase();
  const staffCreateResponse = await worker.fetch(
    makeRequest("/api/tickets", {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customer_name: "Internal customer",
        subject: "Internal issue",
        body: "Created by technician",
      }),
    }),
    {
      ACCESS_TEAM_DOMAIN: teamDomain,
      ACCESS_AUD: audience,
      SUPPORT_DB: database,
    }
  );
  assert.equal(staffCreateResponse.status, 201);
  assert.equal(database.calls[0].values[2], "public");
  assert.equal(database.calls[0].values[5], "general");
});

test("public ticket status validates reference and email before querying D1", async () => {
  const database = makeLookupDatabase(null);
  const response = await worker.fetch(
    makeRequest("/api/public/tickets/status?reference=not-a-reference&email=ada%40example.com"),
    { SUPPORT_DB: database }
  );
  assert.equal(response.status, 400);
  assert.equal(database.calls.length, 0);

  const invalidEmail = await worker.fetch(
    makeRequest("/api/public/tickets/status?reference=VZ-2026-000042&email=invalid"),
    { SUPPORT_DB: database }
  );
  assert.equal(invalidEmail.status, 400);
  assert.equal(database.calls.length, 0);
});

test("public ticket status returns uppercase status, category, subject and creation time", async () => {
  const createdAt = `${new Date().getUTCFullYear()}-11-28 01:23:45`;
  const database = makeLookupDatabase({
    id: 42,
    category: "dmca",
    subject: "Help with account",
    status: "open",
    created_at: createdAt,
  });
  const response = await worker.fetch(
    makeRequest(
      `/api/public/tickets/status?reference=VZ-${new Date().getUTCFullYear()}-000042&email=ADA%40EXAMPLE.COM`
    ),
    { SUPPORT_DB: database }
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), {
    ticket: {
      id: 42,
      reference: `VZ-${new Date().getUTCFullYear()}-000042`,
      category: "dmca",
      subject: "Help with account",
      status: "OPEN",
      created_at: createdAt,
    },
  });
  assert.deepEqual(database.calls[0].values, [
    42,
    String(new Date().getUTCFullYear()),
    "ADA@EXAMPLE.COM",
  ]);
});

test("public ticket status reports CLOSED tickets as CLOSED", async () => {
  const year = new Date().getUTCFullYear();
  const database = makeLookupDatabase({
    id: 8,
    category: "technical",
    subject: "Resolved issue",
    status: "closed",
    created_at: `${year}-01-02 03:04:05`,
  });
  const response = await worker.fetch(
    makeRequest(
      `/api/public/tickets/status?reference=VZ-${year}-000008&email=ada%40example.com`
    ),
    { SUPPORT_DB: database }
  );
  const { ticket } = await response.json();

  assert.equal(response.status, 200);
  assert.equal(ticket.status, "CLOSED");
  assert.equal(ticket.category, "technical");
});

test("public ticket status uses the same not-found response for mismatched credentials", async () => {
  const database = makeLookupDatabase(null);
  const response = await worker.fetch(
    makeRequest("/api/public/tickets/status?reference=VZ-2026-000042&email=wrong%40example.com"),
    { SUPPORT_DB: database }
  );

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: "Ticket not found. Check the reference and email address.",
  });
});

test("public ticket preflight allows an apex and its HTTPS subdomains only", async () => {
  const allowed = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "OPTIONS",
      headers: { Origin: supportOrigin },
    }),
    { PUBLIC_FORM_ORIGINS: publicOrigin }
  );
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), supportOrigin);

  for (const origin of [
    "https://attacker.example",
    "https://vz.gay.attacker.example",
    "https://notvz.gay",
    "http://desk.vz.gay",
    "https://desk.vz.gay:8443",
  ]) {
    const denied = await worker.fetch(
      makeRequest("/api/public/tickets", {
        method: "OPTIONS",
        headers: { Origin: origin },
      }),
      { PUBLIC_FORM_ORIGINS: publicOrigin }
    );
    assert.equal(denied.status, 403, origin);
    assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null, origin);
  }
});

test("public ticket intake rejects unapproved origins before parsing the payload", async () => {
  const response = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "POST",
      headers: {
        Origin: "https://attacker.example",
        "Content-Type": "application/json",
      },
      body: "{invalid",
    }),
    { PUBLIC_FORM_ORIGINS: publicOrigin }
  );

  assert.equal(response.status, 403);
});

test("public ticket intake reports malformed JSON with a client error", async () => {
  const response = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        "Content-Type": "application/json",
      },
      body: "{invalid",
    }),
    { PUBLIC_FORM_ORIGINS: publicOrigin }
  );

  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), publicOrigin);
});

test("public ticket intake rejects non-HTTP target URLs", async () => {
  const database = makeDatabase();
  const response = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customerName: "Ada",
        reporterEmail: "ada@example.com",
        subject: "Abuse report",
        body: "Please review this report.",
        targetUrl: "javascript:alert(1)",
        turnstileToken: "test-token",
      }),
    }),
    {
      SUPPORT_DB: database,
      PUBLIC_FORM_ORIGINS: publicOrigin,
      TURNSTILE_SECRET_KEY: "turnstile-secret",
      TURNSTILE_EXPECTED_HOSTNAMES: "vz.gay",
    }
  );

  assert.equal(response.status, 400);
  assert.equal(database.calls.length, 0);
});

test("public ticket intake allows apex-configured subdomains and persists a reference", async (t) => {
  const database = makeDatabase();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(
      input,
      "https://challenges.cloudflare.com/turnstile/v0/siteverify"
    );
    assert.equal(new URLSearchParams(init.body).get("secret"), "turnstile-secret");
    return Response.json({ success: true, hostname: "support.vz.gay" });
  };
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "POST",
      headers: {
        Origin: supportOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customerName: "Ada",
        reporterEmail: "ada@example.com",
        subject: "Abuse report",
        body: "Please review this report.",
        category: "dmca",
        targetUrl: "https://example.com/report",
        turnstileToken: "test-token",
      }),
    }),
    {
      SUPPORT_DB: database,
      PUBLIC_FORM_ORIGINS: publicOrigin,
      TURNSTILE_SECRET_KEY: "turnstile-secret",
      TURNSTILE_EXPECTED_HOSTNAMES: "vz.gay",
    }
  );

  assert.equal(response.status, 201);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), supportOrigin);
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.equal(result.ticket.id, 42);
  assert.equal(
    result.ticket.reference,
    `VZ-${new Date().getUTCFullYear()}-000042`
  );
  assert.equal(database.calls.length, 1);
  assert.deepEqual(database.calls[0].values, [
    "Ada",
    "ada@example.com",
    "public",
    null,
    null,
    "dmca",
    "https://example.com/report",
    "Abuse report",
    "Please review this report.",
  ]);
});

test("public ticket intake rejects Turnstile responses for another hostname", async (t) => {
  const database = makeDatabase();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ success: true, hostname: "attacker.example" });
  t.after(() => {
    globalThis.fetch = previousFetch;
  });

  const response = await worker.fetch(
    makeRequest("/api/public/tickets", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        customerName: "Ada",
        reporterEmail: "ada@example.com",
        subject: "Abuse report",
        body: "Please review this report.",
        turnstileToken: "test-token",
      }),
    }),
    {
      SUPPORT_DB: database,
      PUBLIC_FORM_ORIGINS: publicOrigin,
      TURNSTILE_SECRET_KEY: "turnstile-secret",
      TURNSTILE_EXPECTED_HOSTNAMES: "vz.gay",
    }
  );

  assert.equal(response.status, 403);
  assert.equal(database.calls.length, 0);
});
