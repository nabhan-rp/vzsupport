const PUBLIC_TICKET_PATH = "/api/public/tickets";
const PUBLIC_TICKET_STATUS_PATH = "/api/public/tickets/status";
const OIDC_ISSUER = "https://accounts.vz.gay";
const OIDC_CLIENT_ID = "vzsupport";
const OIDC_REDIRECT_URI = "https://support.vz.gay/auth/callback";
const OIDC_STATE_COOKIE = "vz_support_oidc_state";
const ACCOUNT_SESSION_COOKIE = "vz_support_account";
const TURNSTILE_SITE_KEY = "0x4AAAAAAGWaOorjmzmCqhEP";
const MAX_REQUEST_BYTES = 16 * 1024;
const ACCESS_KEYS_TTL_MS = 5 * 60 * 1000;

let accessSigningKeys;
let accessSigningKeysUntil = 0;
let accessSigningKeysTeam;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (pathname === "/auth/login" && request.method === "GET") {
        return await startVzLogin(env);
      }
      if (pathname === "/auth/callback" && request.method === "GET") {
        return await completeVzLogin(request, env, url);
      }
      if (pathname === "/api/account/me" && request.method === "GET") {
        return await getAccountMe(request, env);
      }
      if (pathname === "/api/account/tickets" && request.method === "GET") {
        return await listAccountTickets(request, env);
      }
      if (pathname === "/api/account/logout" && request.method === "POST") {
        return logoutAccount(request);
      }
      if (pathname === "/internal/v1/user-summary") {
        if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
        return await getInternalUserSummary(request, url, env);
      }

      if (pathname === PUBLIC_TICKET_PATH) {
        if (request.method === "OPTIONS") {
          const originError = validatePublicOrigin(request, env);
          if (originError) return publicCorsResponse(request, env, originError);
          return publicCorsResponse(request, env, new Response(null, { status: 204 }));
        }
        if (request.method !== "POST") {
          return publicCorsResponse(
            request,
            env,
            json({ error: "Method not allowed" }, 405)
          );
        }
        return await createPublicTicket(request, env);
      }

      if (pathname === PUBLIC_TICKET_STATUS_PATH) {
        if (request.method !== "GET") {
          return json({ error: "Method not allowed" }, 405);
        }
        return await getPublicTicketStatus(url, env);
      }

      const closeMatch = pathname.match(/^\/api\/tickets\/(\d+)\/close$/);
      const staffRoute =
        pathname === "/admin" || pathname === "/api/tickets" || Boolean(closeMatch);

      if (staffRoute) {
        const accessError = await requireStaffAccess(request, env);
        if (accessError) return accessError;
      }

      if ((pathname === "/" || pathname === "/auth/callback") && request.method === "GET") {
        return customerPortalPage();
      }
      if (pathname === "/admin" && request.method === "GET") {
        return technicianPage();
      }
      if (pathname === "/api/tickets" && request.method === "GET") {
        return await listTickets(env);
      }
      if (pathname === "/api/tickets" && request.method === "POST") {
        return await createStaffTicket(request, env);
      }
      if (closeMatch && request.method === "POST") {
        return await closeTicket(closeMatch[1], env);
      }

      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (!(error instanceof RequestError)) {
        console.error("VZ Support request failed", error);
      }
      const response =
        error instanceof RequestError
          ? json({ error: error.message }, error.status)
          : json({ error: "The request could not be completed" }, 500);
      return pathname === PUBLIC_TICKET_PATH
        ? publicCorsResponse(request, env, response)
        : response;
    }
  },
};

async function listTickets(env) {
  if (!env.SUPPORT_DB) {
    return json({ error: "Ticket database is not configured" }, 503);
  }
  const { results } = await env.SUPPORT_DB.prepare(
    "SELECT id, customer_name, reporter_email, reporter_type, vz_username, category, target_url, subject, body, status, created_at FROM tickets ORDER BY created_at DESC LIMIT 100"
  ).all();
  return json({ tickets: results });
}

async function createStaffTicket(request, env) {
  const payload = await readJson(request);
  const ticket = {
    customerName: requiredText(payload.customer_name, "customer_name", 120),
    reporterEmail: optionalEmail(payload.reporter_email),
    category: optionalCategory(payload.category),
    targetUrl: optionalUrl(payload.target_url),
    subject: requiredText(payload.subject, "subject", 200),
    body: requiredText(payload.body, "body", 10000),
  };
  if (!env.SUPPORT_DB) {
    return json({ error: "Ticket database is not configured" }, 503);
  }

  const result = await insertTicket(env.SUPPORT_DB, ticket);
  return json({ ok: true, id: result.meta.last_row_id }, 201);
}

async function createPublicTicket(request, env) {
  const originError = validatePublicOrigin(request, env);
  if (originError) return publicCorsResponse(request, env, originError);

  const payload = await readJson(request);
  const account = await getAccountSession(request, env);
  const ticket = {
    customerName: account?.name || requiredText(payload.customerName, "customerName", 120),
    reporterEmail: account?.email || requiredEmail(payload.reporterEmail),
    reporterType: account ? "vz_account" : "public",
    vzUserSub: account?.sub || null,
    vzUsername: account?.username || null,
    category: optionalCategory(payload.category),
    targetUrl: optionalUrl(payload.targetUrl),
    subject: requiredText(payload.subject, "subject", 200),
    body: requiredText(payload.body, "body", 10000),
  };
  const turnstileToken = requiredText(payload.turnstileToken, "turnstileToken", 2048);

  if (!env.SUPPORT_DB) {
    return publicCorsResponse(
      request,
      env,
      json({ error: "Ticket database is not configured" }, 503)
    );
  }
  if (!(await verifyTurnstile(turnstileToken, request, env))) {
    return publicCorsResponse(
      request,
      env,
      json({ error: "Human verification failed" }, 403)
    );
  }

  const result = await insertTicket(env.SUPPORT_DB, ticket);
  const id = result.meta.last_row_id;
  return publicCorsResponse(
    request,
    env,
    json(
      {
        ok: true,
        ticket: {
          id,
          reference: `VZ-${new Date().getUTCFullYear()}-${String(id).padStart(6, "0")}`,
        },
      },
      201
    )
  );
}

async function getPublicTicketStatus(url, env) {
  const reference = url.searchParams.get("reference")?.trim() ?? "";
  const reporterEmail = url.searchParams.get("email")?.trim() ?? "";
  const match = reference.match(/^VZ-(\d{4})-(\d{6})$/);
  if (!match) {
    throw new RequestError("Enter a ticket reference in the format VZ-YYYY-NNNNNN");
  }
  const email = requiredEmail(reporterEmail);
  if (!env.SUPPORT_DB) {
    return json({ error: "Ticket database is not configured" }, 503);
  }

  const ticketId = Number(match[2]);
  const year = match[1];
  const ticket = await env.SUPPORT_DB.prepare(
    "SELECT id, category, subject, status, created_at FROM tickets WHERE id = ?1 AND strftime('%Y', created_at) = ?2 AND lower(reporter_email) = lower(?3) LIMIT 1"
  )
    .bind(ticketId, year, email)
    .first();
  if (!ticket) {
    return json({ error: "Ticket not found. Check the reference and email address." }, 404);
  }

  return json({
    ticket: {
      id: ticket.id,
      reference: `VZ-${year}-${String(ticket.id).padStart(6, "0")}`,
      category: ticket.category || "general",
      subject: ticket.subject,
      status: String(ticket.status).toUpperCase(),
      created_at: ticket.created_at,
    },
  });
}

function insertTicket(database, ticket) {
  return database
    .prepare(
      "INSERT INTO tickets (customer_name, reporter_email, reporter_type, vz_user_sub, vz_username, category, target_url, subject, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
    )
    .bind(
      ticket.customerName,
      ticket.reporterEmail,
      ticket.reporterType || "public",
      ticket.vzUserSub || null,
      ticket.vzUsername || null,
      ticket.category || "general",
      ticket.targetUrl,
      ticket.subject,
      ticket.body
    )
    .run();
}

async function startVzLogin(env) {
  if (!env.OIDC_SESSION_SECRET) {
    return new Response("Login Akun VZ sedang belum tersedia.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  try {
    const metadata = await loadOidcMetadata(env);
    const verifier = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64UrlEncode(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
    );
    const state = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const stateCookie = await signCookiePayload(
      { state, verifier, nonce, exp: Math.floor(Date.now() / 1000) + 600 },
      env.OIDC_SESSION_SECRET
    );
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: OIDC_CLIENT_ID,
      redirect_uri: OIDC_REDIRECT_URI,
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return new Response(null, {
      status: 302,
      headers: {
        Location: authorizeUrl.toString(),
        "Set-Cookie": `${OIDC_STATE_COOKIE}=${stateCookie}; Path=/auth/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const diagnostic = error instanceof Error ? error.message : String(error);
    console.error(`VZ Account sign-in could not start: ${diagnostic}`);
    return new Response("Login Akun VZ belum dapat dimulai. Silakan coba kembali.", {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

async function completeVzLogin(request, env, url) {
  const clearStateCookie = `${OIDC_STATE_COOKIE}=; Path=/auth/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  if (!env.OIDC_SESSION_SECRET) return Response.redirect(`${url.origin}/?login=unavailable`, 302);

  const stateCookie = readCookie(request, OIDC_STATE_COOKIE);
  const state = stateCookie
    ? await verifyCookiePayload(stateCookie, env.OIDC_SESSION_SECRET)
    : null;
  const callbackState = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  if (!state || state.exp < Math.floor(Date.now() / 1000) || !constantTimeEqualString(state.state, callbackState) || !code) {
    return new Response(null, {
      status: 302,
      headers: { Location: `${url.origin}/?login=failed`, "Set-Cookie": clearStateCookie, "Cache-Control": "no-store" },
    });
  }

  try {
    const metadata = await loadOidcMetadata(env);
    const tokenResponse = await fetchWithRetry(metadata.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: OIDC_CLIENT_ID,
        redirect_uri: OIDC_REDIRECT_URI,
        code_verifier: state.verifier,
      }),
    }, env);
    if (!tokenResponse.ok) {
      const providerError = await tokenResponse.clone().text().catch(() => "");
      let providerCode = "";
      try {
        providerCode = typeof (await tokenResponse.clone().json())?.error === "string"
          ? (await tokenResponse.clone().json()).error
          : "";
      } catch {}
      throw new Error(
        `Authorization code exchange failed (${tokenResponse.status}${providerCode ? ` ${providerCode}` : ""}${providerError && !providerCode ? ` ${providerError.slice(0, 160)}` : ""})`
      );
    }
    const tokens = await tokenResponse.json();
    if (typeof tokens.access_token !== "string" || typeof tokens.id_token !== "string") {
      throw new Error("OIDC token response is incomplete");
    }
    const idClaims = await verifyIdToken(tokens.id_token, metadata, state.nonce, env);

    const userInfoResponse = await fetchWithRetry(metadata.userinfo_endpoint, {
      headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
    }, env);
    if (!userInfoResponse.ok) throw new Error("OIDC user profile could not be verified");
    const user = await userInfoResponse.json();
    if (
      typeof user.sub !== "string" ||
      user.sub !== idClaims.sub ||
      typeof user.email !== "string" ||
      user.email !== idClaims.email ||
      idClaims.email_verified !== true
    ) {
      throw new Error("OIDC user profile is incomplete");
    }
    if (userInfoResponse.url && new URL(userInfoResponse.url).origin !== OIDC_ISSUER) {
      throw new Error("OIDC issuer mismatch");
    }

    const sessionCookie = await signCookiePayload(
      {
        sub: requiredText(user.sub, "sub", 255),
        username: optionalText(user.preferred_username, 80) || "",
        name: requiredText(
          (typeof user.name === "string" && user.name.trim()) || user.preferred_username || user.email,
          "name",
          120
        ),
        email: requiredEmail(user.email),
        exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60,
      },
      env.OIDC_SESSION_SECRET
    );
    const headers = new Headers({
      Location: `${url.origin}/`,
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      `${ACCOUNT_SESSION_COOKIE}=${sessionCookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800`
    );
    headers.append("Set-Cookie", clearStateCookie);
    return new Response(null, {
      status: 302,
      headers,
    });
  } catch (error) {
    const diagnostic = error instanceof Error ? error.message : String(error);
    console.error(`VZ Account sign-in could not be completed: ${diagnostic}`);
    return new Response(null, {
      status: 302,
      headers: { Location: `${url.origin}/?login=failed`, "Set-Cookie": clearStateCookie, "Cache-Control": "no-store" },
    });
  }
}

async function loadOidcMetadata(env) {
  let metadata;
  try {
    const response = await fetchWithRetry(`${OIDC_ISSUER}/.well-known/openid-configuration`, {
      headers: { Accept: "application/json" },
    }, env);
    if (!response.ok) throw new Error(`OIDC discovery failed (${response.status})`);
    metadata = await response.json();
  } catch (error) {
    console.error(`VZ Account OIDC discovery unavailable, using verified endpoints: ${error instanceof Error ? error.message : String(error)}`);
    metadata = {
      issuer: OIDC_ISSUER,
      authorization_endpoint: `${OIDC_ISSUER}/oauth/authorize`,
      token_endpoint: `${OIDC_ISSUER}/oauth/token`,
      userinfo_endpoint: `${OIDC_ISSUER}/oauth/userinfo`,
      jwks_uri: `${OIDC_ISSUER}/.well-known/jwks.json`,
    };
  }
  if (metadata.issuer !== OIDC_ISSUER) throw new Error("OIDC issuer mismatch");
  for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.userinfo_endpoint, metadata.jwks_uri]) {
    if (typeof endpoint !== "string" || new URL(endpoint).origin !== OIDC_ISSUER) {
      throw new Error("OIDC endpoint is not trusted");
    }
  }
  return metadata;
}

async function fetchWithRetry(url, init, env, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = env?.VZACCOUNTS
        ? await env.VZACCOUNTS.fetch(new Request(url, init))
        : await fetch(url, init);
      if (
        response.ok ||
        ![502, 522, 523, 524].includes(response.status) ||
        attempt === attempts - 1
      ) {
        return response;
      }
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  throw lastError || new Error("OIDC request failed");
}

async function verifyIdToken(token, metadata, expectedNonce, env) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("OIDC ID token is invalid");
  const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
  if (header.alg !== "ES256" || typeof header.kid !== "string") {
    throw new Error("OIDC ID token algorithm is not accepted");
  }
  const keysResponse = await fetchWithRetry(metadata.jwks_uri, { headers: { Accept: "application/json" } }, env);
  if (!keysResponse.ok) throw new Error("OIDC signing keys are unavailable");
  const keySet = await keysResponse.json();
  const jwk = Array.isArray(keySet.keys)
    ? keySet.keys.find((candidate) => candidate.kid === header.kid && candidate.kty === "EC" && candidate.crv === "P-256")
    : null;
  if (!jwk) throw new Error("OIDC signing key was not found");
  const publicKey = await crypto.subtle.importKey(
    "jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]
  );
  const validSignature = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    decodeBase64Url(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  const now = Math.floor(Date.now() / 1000);
  const audienceValid = Array.isArray(claims.aud)
    ? claims.aud.includes(OIDC_CLIENT_ID)
    : claims.aud === OIDC_CLIENT_ID;
  if (
    !validSignature ||
    claims.iss !== OIDC_ISSUER ||
    !audienceValid ||
    typeof claims.exp !== "number" ||
    claims.exp <= now ||
    (typeof claims.nbf === "number" && claims.nbf > now) ||
    typeof claims.sub !== "string" ||
    !constantTimeEqualString(String(claims.nonce || ""), expectedNonce)
  ) {
    throw new Error("OIDC ID token could not be verified");
  }
  return claims;
}

async function getAccountSession(request, env) {
  if (!env.OIDC_SESSION_SECRET) return null;
  const cookie = readCookie(request, ACCOUNT_SESSION_COOKIE);
  if (!cookie) return null;
  const session = await verifyCookiePayload(cookie, env.OIDC_SESSION_SECRET);
  if (!session || session.exp <= Math.floor(Date.now() / 1000)) return null;
  return session;
}

async function getAccountMe(request, env) {
  const session = await getAccountSession(request, env);
  if (!session) return json({ authenticated: false, user: null }, 200);
  return json({
    authenticated: true,
    user: { sub: session.sub, username: session.username, name: session.name, email: session.email },
  });
}

async function listAccountTickets(request, env) {
  const session = await getAccountSession(request, env);
  if (!session) return json({ error: "Akun VZ login required" }, 401);
  if (!env.SUPPORT_DB) return json({ error: "Ticket database is not configured" }, 503);
  const { results } = await env.SUPPORT_DB.prepare(
    "SELECT id, category, subject, status, created_at FROM tickets WHERE vz_user_sub = ?1 OR lower(reporter_email) = lower(?2) ORDER BY created_at DESC LIMIT 100"
  ).bind(session.sub, session.email).all();
  return json({ tickets: results });
}

function logoutAccount(request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return json({ error: "Origin is not allowed" }, 403);
  return json({ ok: true }, 200, {
    "Set-Cookie": `${ACCOUNT_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  });
}

async function getInternalUserSummary(request, url, env) {
  const providedSecret = request.headers.get("X-VZ-Internal-Secret") || "";
  if (!env.INTERNAL_RPC_SECRET || !constantTimeEqualString(providedSecret, env.INTERNAL_RPC_SECRET)) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (url.searchParams.get("serviceId") !== "support" || url.searchParams.get("domain") !== "support.vz.gay") {
    return json({ error: "Invalid service" }, 400);
  }
  if (!env.SUPPORT_DB) return json({ error: "Ticket database is not configured" }, 503);

  const userSub = request.headers.get("X-VZ-User-Sub")?.trim() || request.headers.get("X-VZ-Legacy-Sub")?.trim() || "";
  const userEmail = request.headers.get("X-VZ-User-Email")?.trim() || "";
  const vzMail = request.headers.get("X-VZ-Mail")?.trim() || request.headers.get("X-VZ-User-VzMail")?.trim() || "";
  if (!userSub && !userEmail && !vzMail) return json({ error: "User identity is required" }, 400);

  const row = await env.SUPPORT_DB.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_count, COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS closed_count, MAX(created_at) AS last_activity FROM tickets WHERE vz_user_sub = ?1 OR lower(reporter_email) IN (lower(?2), lower(?3))"
  ).bind(userSub, userEmail, vzMail).first();
  const total = Number(row?.total || 0);
  const openCount = Number(row?.open_count || 0);
  const closedCount = Number(row?.closed_count || 0);
  const summaryId = total
    ? `${openCount} tiket bantuan terbuka · ${closedCount} selesai`
    : "Belum ada tiket bantuan aktif";
  const summaryEn = total
    ? `${openCount} open support ticket${openCount === 1 ? "" : "s"} · ${closedCount} closed`
    : "No active support tickets";
  return json({
    ok: true,
    serviceId: "support",
    hasActivity: total > 0,
    summaryId,
    summaryEn,
    highlights: [
      { labelId: "Tiket terbuka", labelEn: "Open tickets", value: String(openCount) },
      { labelId: "Tiket selesai", labelEn: "Closed tickets", value: String(closedCount) },
    ],
    lastActivityAt: toIsoTimestamp(row?.last_activity),
  });
}

function toIsoTimestamp(value) {
  if (typeof value !== "string" || !value) return null;
  const timestamp = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp.toISOString();
}

function readCookie(request, name) {
  const cookieHeader = request.headers.get("cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return part.slice(separator + 1).trim();
  }
  return "";
}

async function signCookiePayload(payload, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await getCookieEncryptionKey(secret);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(JSON.stringify(payload))
    )
  );
  return `${base64UrlEncode(iv)}.${base64UrlEncode(ciphertext)}`;
}

async function verifyCookiePayload(value, secret) {
  const parts = value.split(".");
  if (parts.length !== 2) return null;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decodeBase64Url(parts[0]) },
      await getCookieEncryptionKey(secret),
      decodeBase64Url(parts[1])
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
}

async function getCookieEncryptionKey(secret) {
  const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", keyMaterial, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqualString(left, right) {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function closeTicket(id, env) {
  if (!env.SUPPORT_DB) {
    return json({ error: "Ticket database is not configured" }, 503);
  }
  const result = await env.SUPPORT_DB.prepare(
    "UPDATE tickets SET status = 'closed' WHERE id = ?1 AND status = 'open'"
  )
    .bind(Number(id))
    .run();
  if (!result.meta.changes) {
    return json({ error: "Ticket not found or already closed" }, 404);
  }
  return json({ ok: true });
}

class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

async function requireStaffAccess(request, env) {
  const teamDomain = normalizeAccessTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const audience = env.ACCESS_AUD?.trim();
  if (!teamDomain || !audience) {
    return json({ error: "Staff access is not configured" }, 503);
  }

  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) {
    return json({ error: "Cloudflare Access authentication required" }, 401);
  }
  const parts = token.split(".");
  if (parts.length !== 3) return json({ error: "Invalid Access token" }, 401);

  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
  } catch {
    return json({ error: "Invalid Access token" }, 401);
  }

  if (
    !header ||
    typeof header !== "object" ||
    !claims ||
    typeof claims !== "object" ||
    header.alg !== "RS256" ||
    typeof header.kid !== "string"
  ) {
    return json({ error: "Invalid Access token" }, 401);
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    claims.iss !== `https://${teamDomain}` ||
    !audienceMatches(claims.aud, audience) ||
    typeof claims.exp !== "number" ||
    claims.exp <= now ||
    (typeof claims.nbf === "number" && claims.nbf > now) ||
    typeof claims.email !== "string"
  ) {
    return json({ error: "Access token is not authorized for this application" }, 401);
  }

  const signingKey = await getAccessSigningKey(teamDomain, header.kid);
  try {
    const isValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      signingKey,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (isValid) return null;
  } catch {
    return json({ error: "Invalid Access token signature" }, 401);
  }
  return json({ error: "Invalid Access token signature" }, 401);
}

function normalizeAccessTeamDomain(value) {
  if (typeof value !== "string") return "";
  const domain = value.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  return /^[a-z0-9.-]+$/i.test(domain) ? domain : "";
}

function audienceMatches(claim, expected) {
  return Array.isArray(claim) ? claim.includes(expected) : claim === expected;
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

async function getAccessSigningKey(teamDomain, keyId) {
  if (
    !accessSigningKeys ||
    accessSigningKeysTeam !== teamDomain ||
    accessSigningKeysUntil <= Date.now()
  ) {
    const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`Could not load Cloudflare Access signing keys (${response.status})`);
    }
    const certificateSet = await response.json();
    const jwkKeys = Array.isArray(certificateSet.keys)
      ? certificateSet.keys
      : certificateSet.jwk_public_certs;
    if (!Array.isArray(jwkKeys)) {
      throw new Error("Cloudflare Access returned no JWK signing keys");
    }

    const signingKeys = new Map();
    for (const publicKey of jwkKeys) {
      if (publicKey.kid && publicKey.kty === "RSA" && publicKey.n && publicKey.e) {
        signingKeys.set(
          publicKey.kid,
          await crypto.subtle.importKey(
            "jwk",
            { kty: "RSA", n: publicKey.n, e: publicKey.e, alg: "RS256", ext: true },
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"]
          )
        );
      }
    }
    accessSigningKeys = signingKeys;
    accessSigningKeysTeam = teamDomain;
    accessSigningKeysUntil = Date.now() + ACCESS_KEYS_TTL_MS;
  }

  const key = accessSigningKeys.get(keyId);
  if (!key) throw new RequestError("Unknown Cloudflare Access signing key", 401);
  return key;
}

async function readJson(request) {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new RequestError("Content-Type must be application/json", 415);
  }
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > MAX_REQUEST_BYTES) {
    throw new RequestError("Request body is too large", 413);
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new RequestError("Request body must be valid JSON");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RequestError("Request body must be a JSON object");
  }
  return payload;
}

function requiredText(value, field, maxLength) {
  if (typeof value !== "string") throw new RequestError(`${field} is required`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new RequestError(`${field} must contain 1-${maxLength} characters`);
  }
  return normalized;
}

function optionalText(value, maxLength) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > maxLength) {
    throw new RequestError(`Optional text must be no longer than ${maxLength} characters`);
  }
  return value.trim() || null;
}

function optionalCategory(value) {
  return optionalText(value, 80) || "general";
}

function requiredEmail(value) {
  const email = requiredText(value, "reporterEmail", 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new RequestError("reporterEmail must be a valid email address");
  }
  return email;
}

function optionalEmail(value) {
  if (value === undefined || value === null || value === "") return null;
  return requiredEmail(value);
}

function optionalUrl(value) {
  const targetUrl = optionalText(value, 2048);
  if (!targetUrl) return null;
  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    throw new RequestError("targetUrl must be an absolute HTTP or HTTPS URL");
  }
  if (
    !["http:", "https:"].includes(parsedUrl.protocol) ||
    parsedUrl.username ||
    parsedUrl.password
  ) {
    throw new RequestError("targetUrl must be an absolute HTTP or HTTPS URL");
  }
  return parsedUrl.toString();
}

function allowedPublicOrigins(env) {
  return (env.PUBLIC_FORM_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function matchesConfiguredHostname(hostname, configuredHostnames) {
  const normalizedHostname = hostname.toLowerCase();
  return configuredHostnames.some((configuredHostname) => {
    const normalizedConfiguredHostname = configuredHostname.toLowerCase();
    return (
      normalizedHostname === normalizedConfiguredHostname ||
      normalizedHostname.endsWith(`.${normalizedConfiguredHostname}`)
    );
  });
}

function isAllowedPublicOrigin(origin, env) {
  if (!origin) return false;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  if (parsedOrigin.origin !== origin) return false;

  return allowedPublicOrigins(env).some((configuredOrigin) => {
    if (origin === configuredOrigin) return true;
    let parsedConfiguredOrigin;
    try {
      parsedConfiguredOrigin = new URL(configuredOrigin);
    } catch {
      return false;
    }
    return (
      parsedOrigin.protocol === "https:" &&
      parsedConfiguredOrigin.protocol === "https:" &&
      parsedOrigin.port === parsedConfiguredOrigin.port &&
      parsedConfiguredOrigin.origin === configuredOrigin &&
      matchesConfiguredHostname(
        parsedOrigin.hostname,
        [parsedConfiguredOrigin.hostname]
      )
    );
  });
}

function validatePublicOrigin(request, env) {
  const origin = request.headers.get("origin");
  if (!isAllowedPublicOrigin(origin, env)) {
    return json({ error: "Origin is not allowed" }, 403);
  }
  return null;
}

function publicCorsResponse(request, env, response) {
  const origin = request.headers.get("origin");
  const headers = new Headers(response.headers);
  headers.set("Vary", "Origin");
  headers.set("Cache-Control", "no-store");
  if (isAllowedPublicOrigin(origin, env)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
    headers.set("Access-Control-Max-Age", "600");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function verifyTurnstile(token, request, env) {
  if (!env.TURNSTILE_SECRET_KEY || !env.TURNSTILE_EXPECTED_HOSTNAMES) {
    throw new RequestError("Public ticket verification is not configured", 503);
  }
  const form = new URLSearchParams({
    secret: env.TURNSTILE_SECRET_KEY,
    response: token,
  });
  const sourceIp = request.headers.get("cf-connecting-ip");
  if (sourceIp) form.set("remoteip", sourceIp);

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Turnstile verification failed (${response.status})`);
  }
  const result = await response.json();
  const allowedHostnames = env.TURNSTILE_EXPECTED_HOSTNAMES
    .split(",")
    .map((hostname) => hostname.trim())
    .filter(Boolean);
  return (
    result.success === true &&
    typeof result.hostname === "string" &&
    matchesConfiguredHostname(result.hostname, allowedHostnames)
  );
}

function customerPortalPage() {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="#10263e">
    <title>VZ Support · Customer Help Center</title>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
    <style>
      :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; color: var(--text-color); background: var(--page-bg); --page-bg: #f3f6fb; --text-color: #172033; --surface: #fff; --surface-border: #e1e7ef; --muted-color: #66748a; --input-bg: #fff; --input-border: #cbd5e1; --panel-bg: #f2f8f6; --panel-text: #516276; --panel-link: #145f62; --result-bg: #f7fafc; --result-border: #dce5ec; --footer-color: #758197; --footer-link: #315a76; --ticket-border: #e1e7ef; --surface-shadow: #15345112; --status-bg: #e6f4ef; --status-color: #17664e; }
      :root[data-theme="dark"] { color-scheme: dark; --page-bg: #111a22; --text-color: #e4edf1; --surface: #1c2932; --surface-border: #344650; --muted-color: #a6b8c2; --input-bg: #14212a; --input-border: #455963; --panel-bg: #1c3735; --panel-text: #c1d5cf; --panel-link: #87d6c9; --result-bg: #15232c; --result-border: #354852; --footer-color: #a5b4bc; --footer-link: #b7dce5; --ticket-border: #344650; --surface-shadow: #0005; --status-bg: #21463b; --status-color: #a6e2c9; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; }
      header { color: white; background: linear-gradient(120deg, #10263e, #174f65 60%, #415b92); padding: 48px max(24px, calc((100vw - 1060px) / 2)); }
      header p { max-width: 650px; margin: 10px 0 0; color: #d3e2ef; line-height: 1.6; }
      .header-links, .account-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 18px; }
      .header-links a { color: #fff; font-size: .88rem; font-weight: 650; }
      .theme-switch { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid #ffffff70; border-radius: 8px; background: #10263e55; }
      .theme-switch button { padding: 6px 9px; border-radius: 5px; color: #fff; background: transparent; font-size: .78rem; }
      .theme-switch button[aria-pressed="true"] { color: #10263e; background: #fff; }
      .account-panel { margin: 18px 0 22px; padding: 14px; border-left: 3px solid #287d70; background: var(--panel-bg); }
      .account-panel p { margin: 0; color: var(--panel-text); font-size: .88rem; line-height: 1.5; }
      .account-panel a { color: var(--panel-link); font-weight: 700; }
      .account-actions button { padding: 8px 12px; font-size: .84rem; }
      .account-ticket { padding: 11px 0; border-top: 1px solid var(--ticket-border); }
      .account-ticket strong { display: block; font-size: .9rem; }
      .account-ticket span { color: var(--muted-color); font-size: .8rem; }
      .eyebrow { color: #9de2d1; font-size: .76rem; font-weight: 750; letter-spacing: .14em; text-transform: uppercase; }
      h1 { margin: 8px 0 0; font-size: clamp(2rem, 5vw, 3rem); letter-spacing: -.04em; }
      main { max-width: 1060px; margin: -22px auto 48px; padding: 0 20px; display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(280px, .8fr); gap: 20px; align-items: start; }
      section { background: var(--surface); border: 1px solid var(--surface-border); border-radius: 16px; padding: clamp(20px, 4vw, 30px); box-shadow: 0 12px 35px var(--surface-shadow); }
      h2 { margin: 0; font-size: 1.2rem; letter-spacing: -.02em; }
      .intro { color: var(--muted-color); margin: 8px 0 20px; font-size: .92rem; line-height: 1.55; }
      label { display: block; margin: 14px 0 6px; font-size: .83rem; font-weight: 680; }
      input, textarea, select { display: block; width: 100%; padding: 11px 12px; border: 1px solid var(--input-border); border-radius: 9px; color: var(--text-color); background: var(--input-bg); font: inherit; }
      input:focus, textarea:focus, select:focus { outline: 3px solid #2d8e7940; border-color: #287d70; }
      textarea { min-height: 130px; resize: vertical; }
      button { border: 0; border-radius: 9px; padding: 11px 16px; color: white; background: #176b70; font: inherit; font-weight: 700; cursor: pointer; }
      button:hover { background: #12595e; }
      button:disabled { opacity: .6; cursor: wait; }
      .submit-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; margin-top: 18px; }
      .message { min-height: 1.4em; margin: 12px 0 0; color: #176b70; font-size: .88rem; line-height: 1.5; overflow-wrap: anywhere; }
      .message.error { color: #a23838; }
      .lookup { margin-top: 20px; }
      .result { margin-top: 18px; padding: 16px; border: 1px solid var(--result-border); border-radius: 10px; background: var(--result-bg); }
      .result h3 { margin: 0; font-size: 1rem; }
      .result-meta { margin: 7px 0 12px; color: var(--muted-color); font-size: .82rem; }
      .result-body { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; font-size: .9rem; }
      .status { display: inline-flex; padding: 4px 9px; border-radius: 999px; background: var(--status-bg); color: var(--status-color); font-size: .76rem; font-weight: 750; text-transform: uppercase; }
      footer { max-width: 1060px; margin: 0 auto; padding: 0 20px 34px; color: var(--footer-color); font-size: .8rem; }
      footer a { color: var(--footer-link); }
      .hidden { display: none; }
      @media (max-width: 760px) { header { padding: 34px 22px 48px; } main { grid-template-columns: 1fr; margin-top: -20px; } }
    </style>
  </head>
  <body>
    <header>
      <div class="eyebrow">VZ Ecosystem · Customer Care</div>
      <h1>Pusat Bantuan VZ</h1>
      <p>Hubungi tim Customer Support VZ atau cek status tiket Anda menggunakan nomor referensi dan email yang digunakan saat mengirim tiket.</p>
      <nav class="header-links" aria-label="Layanan VZ">
        <a href="https://myaccount.vz.gay">Kelola Akun VZ</a>
        <a href="https://vz.gay">vz.gay</a>
        <a href="/auth/login">Masuk dengan Akun VZ</a>
        <div class="theme-switch" role="group" aria-label="Tema tampilan">
          <button type="button" data-theme-choice="light" aria-pressed="false">Terang</button>
          <button type="button" data-theme-choice="dark" aria-pressed="false">Gelap</button>
          <button type="button" data-theme-choice="system" aria-pressed="true">Sistem</button>
        </div>
      </nav>
    </header>
    <main>
      <section aria-labelledby="create-heading">
        <h2 id="create-heading">Hubungi CS &amp; Bantuan VZ</h2>
        <p class="intro">Ceritakan kendala atau laporan Anda. Nomor referensi tiket akan ditampilkan setelah tiket berhasil disimpan.</p>
        <div class="account-panel" id="account-panel">
          <p id="account-message">Anda dapat mengirim tiket sebagai pengunjung umum, atau masuk untuk mengisi data otomatis dan melihat tiket akun Anda.</p>
          <div class="account-actions">
            <a id="account-login" href="/auth/login">Masuk dengan Akun VZ</a>
            <button id="account-logout" class="hidden" type="button">Keluar</button>
          </div>
        </div>
        <form id="ticket-form">
          <label for="customer-name">Nama</label>
          <input id="customer-name" name="customerName" maxlength="120" autocomplete="name" required>
          <label for="reporter-email">Alamat email</label>
          <input id="reporter-email" name="reporterEmail" type="email" maxlength="254" autocomplete="email" required>
          <label for="category">Kategori bantuan</label>
          <select id="category" name="category" required>
            <option value="general">Umum</option>
            <option value="account">Akun</option>
            <option value="technical">Teknis</option>
            <option value="billing">Tagihan</option>
            <option value="dmca">DMCA / Hak Cipta</option>
            <option value="phishing">Phishing / Penipuan</option>
            <option value="animal_eco">Kekerasan Hewan / Lingkungan</option>
          </select>
          <label for="subject">Subjek</label>
          <input id="subject" name="subject" maxlength="200" required>
          <label for="body">Detail bantuan atau laporan</label>
          <textarea id="body" name="body" maxlength="10000" required></textarea>
          <div class="submit-row">
            <div class="cf-turnstile" data-sitekey="${TURNSTILE_SITE_KEY}" data-theme="light" data-action="support-ticket" data-callback="onTurnstileSuccess" data-expired-callback="onTurnstileExpired" data-error-callback="onTurnstileError"></div>
            <button id="submit-ticket" type="submit" disabled>Kirim tiket</button>
          </div>
          <p id="submit-message" class="message" role="status" aria-live="polite"></p>
        </form>
      </section>
      <section class="lookup" aria-labelledby="lookup-heading">
        <h2 id="lookup-heading">Cek Status Tiket</h2>
        <p class="intro">Masukkan nomor referensi tiket dan email yang digunakan saat tiket dikirim.</p>
        <form id="lookup-form">
          <label for="reference">Nomor tiket</label>
          <input id="reference" name="reference" placeholder="VZ-2026-000123" pattern="VZ-[0-9]{4}-[0-9]{6}" maxlength="14" autocomplete="off" required>
          <label for="lookup-email">Alamat email</label>
          <input id="lookup-email" name="email" type="email" maxlength="254" autocomplete="email" required>
          <div class="submit-row"><button id="lookup-button" type="submit">Cek status</button></div>
          <p id="lookup-message" class="message" role="status" aria-live="polite"></p>
        </form>
        <article id="ticket-result" class="result hidden" aria-live="polite"></article>
        <div id="account-tickets" class="hidden" aria-live="polite">
          <h2 style="margin-top:24px">Tiket Akun VZ</h2>
          <div id="account-ticket-list"></div>
        </div>
      </section>
    </main>
    <footer>For urgent safety concerns, use the appropriate emergency reporting channel. <a href="https://myaccount.vz.gay">Kelola Akun VZ</a> · <a href="https://vz.gay">vz.gay</a></footer>
    <script>
      const ticketForm = document.getElementById("ticket-form");
      const submitButton = document.getElementById("submit-ticket");
      const submitMessage = document.getElementById("submit-message");
      const lookupForm = document.getElementById("lookup-form");
      const lookupButton = document.getElementById("lookup-button");
      const lookupMessage = document.getElementById("lookup-message");
      const ticketResult = document.getElementById("ticket-result");
      const accountMessage = document.getElementById("account-message");
      const accountLogin = document.getElementById("account-login");
      const accountLogout = document.getElementById("account-logout");
      const accountTickets = document.getElementById("account-tickets");
      const accountTicketList = document.getElementById("account-ticket-list");
      const themeButtons = document.querySelectorAll("[data-theme-choice]");
      const themeColor = document.querySelector('meta[name="theme-color"]');
      const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
      const themeStorageKey = "vz-support-theme";
      let selectedTheme = "system";
      let signedInUser = null;

      try {
        const savedTheme = localStorage.getItem(themeStorageKey);
        if (["light", "dark", "system"].includes(savedTheme)) selectedTheme = savedTheme;
      } catch {}

      function applyTheme() {
        const resolvedTheme = selectedTheme === "system"
          ? (systemTheme.matches ? "dark" : "light")
          : selectedTheme;
        document.documentElement.dataset.theme = resolvedTheme;
        themeColor.content = resolvedTheme === "dark" ? "#111a22" : "#10263e";
        themeButtons.forEach((button) => {
          button.setAttribute("aria-pressed", String(button.dataset.themeChoice === selectedTheme));
        });
      }

      themeButtons.forEach((button) => {
        button.addEventListener("click", () => {
          selectedTheme = button.dataset.themeChoice;
          try { localStorage.setItem(themeStorageKey, selectedTheme); } catch {}
          applyTheme();
        });
      });
      systemTheme.addEventListener("change", () => {
        if (selectedTheme === "system") applyTheme();
      });
      applyTheme();

      async function loadAccountTickets() {
        if (!signedInUser) return;
        try {
          const response = await fetch("/api/account/tickets", { headers: { Accept: "application/json" } });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Tiket akun tidak dapat dimuat.");
          accountTicketList.replaceChildren();
          if (!result.tickets.length) {
            accountTicketList.append(document.createTextNode("Belum ada tiket dari akun ini."));
          } else {
            for (const ticket of result.tickets) {
              const row = document.createElement("div");
              row.className = "account-ticket";
              const title = document.createElement("strong");
              title.textContent = ticket.subject;
              const meta = document.createElement("span");
              const year = String(ticket.created_at || "").slice(0, 4);
              meta.textContent = "VZ-" + year + "-" + String(ticket.id).padStart(6, "0") + " · " + String(ticket.status).toUpperCase() + " · " + (ticket.created_at || "");
              row.append(title, meta);
              accountTicketList.append(row);
            }
          }
          accountTickets.classList.remove("hidden");
        } catch (error) {
          accountTicketList.textContent = error.message || "Tiket akun tidak dapat dimuat.";
          accountTickets.classList.remove("hidden");
        }
      }

      async function loadAccountSession() {
        const loginIssue = new URLSearchParams(window.location.search).get("login");
        if (loginIssue) {
          showMessage(document.getElementById("submit-message"), "Login Akun VZ belum berhasil. Silakan coba kembali.", true);
          window.history.replaceState({}, "", window.location.pathname);
        }
        try {
          const response = await fetch("/api/account/me", { headers: { Accept: "application/json" } });
          const result = await response.json();
          if (!result.authenticated || !result.user) return;
          signedInUser = result.user;
          document.getElementById("customer-name").value = result.user.name;
          document.getElementById("reporter-email").value = result.user.email;
          document.getElementById("customer-name").readOnly = true;
          document.getElementById("reporter-email").readOnly = true;
          accountMessage.textContent = "Masuk sebagai " + result.user.name + (result.user.username ? " (@" + result.user.username + ")" : "") + ". Tiket baru akan ditautkan ke Akun VZ Anda.";
          accountLogin.classList.add("hidden");
          accountLogout.classList.remove("hidden");
          await loadAccountTickets();
        } catch {}
      }

      accountLogout.addEventListener("click", async () => {
        await fetch("/api/account/logout", { method: "POST" });
        window.location.reload();
      });

      const requestedReference = new URLSearchParams(window.location.search).get("ref");
      if (requestedReference && /^VZ-\d{4}-\d{6}$/.test(requestedReference)) {
        document.getElementById("reference").value = requestedReference;
      }

      window.onTurnstileSuccess = () => { submitButton.disabled = false; };
      window.onTurnstileExpired = () => {
        submitButton.disabled = true;
        submitMessage.textContent = "Verification expired. Complete the challenge again.";
        submitMessage.classList.add("error");
      };
      window.onTurnstileError = () => {
        submitButton.disabled = true;
        submitMessage.textContent = "Verification could not load. Refresh the page and try again.";
        submitMessage.classList.add("error");
      };

      function showMessage(element, message, isError = false) {
        element.textContent = message;
        element.classList.toggle("error", isError);
      }

      function resetChallenge() {
        submitButton.disabled = true;
        if (window.turnstile) window.turnstile.reset();
      }

      ticketForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (submitButton.disabled) return;
        submitButton.disabled = true;
        showMessage(submitMessage, "Mengirim tiket…");
        const values = new FormData(ticketForm);
        const payload = {
          customerName: values.get("customerName"),
          reporterEmail: values.get("reporterEmail"),
          category: values.get("category"),
          subject: values.get("subject"),
          body: values.get("body"),
          turnstileToken: values.get("cf-turnstile-response"),
        };
        try {
          const response = await fetch("/api/public/tickets", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Unable to submit your request.");
          if (!result.ticket || typeof result.ticket.reference !== "string") {
            throw new Error("The request was accepted but no ticket reference was returned. Please contact support.");
          }
          showMessage(submitMessage, "Tiket berhasil dikirim. Nomor referensi: " + result.ticket.reference);
          ticketForm.reset();
          if (signedInUser) {
            document.getElementById("customer-name").value = signedInUser.name;
            document.getElementById("reporter-email").value = signedInUser.email;
            await loadAccountTickets();
          }
        } catch (error) {
          showMessage(submitMessage, error.message || "Tiket gagal dikirim. Silakan coba kembali.", true);
        } finally {
          resetChallenge();
        }
      });

      function addResultText(parent, tagName, className, value) {
        const element = document.createElement(tagName);
        element.className = className;
        element.textContent = value;
        parent.append(element);
      }

      lookupForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        lookupButton.disabled = true;
        ticketResult.classList.add("hidden");
        ticketResult.replaceChildren();
        showMessage(lookupMessage, "Memeriksa status tiket…");
        const values = new FormData(lookupForm);
        const query = new URLSearchParams({
          reference: String(values.get("reference")).trim().toUpperCase(),
          email: String(values.get("email")).trim(),
        });
        try {
          const response = await fetch("/api/public/tickets/status?" + query.toString(), {
            headers: { Accept: "application/json" },
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Ticket not found.");
          const ticket = result.ticket;
          addResultText(ticketResult, "h3", "", ticket.reference);
          addResultText(ticketResult, "p", "result-meta", "Dibuat: " + ticket.created_at);
          addResultText(ticketResult, "span", "status", ticket.status);
          addResultText(ticketResult, "p", "result-meta", "Kategori: " + String(ticket.category || "general").toUpperCase());
          addResultText(ticketResult, "h4", "", ticket.subject);
          ticketResult.classList.remove("hidden");
          showMessage(lookupMessage, "Status tiket ditemukan.");
        } catch (error) {
          showMessage(lookupMessage, error.message || "Tiket tidak ditemukan. Periksa nomor tiket dan email.", true);
        } finally {
          lookupButton.disabled = false;
        }
      });

      loadAccountSession();
    </script>
  </body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline' https://challenges.cloudflare.com; style-src 'unsafe-inline'; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  });
}

function technicianPage() {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>VZ Support · Technician Console</title>
    <style>
      :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, sans-serif; color: #172033; background: #f4f7fb; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; }
      header { color: white; background: linear-gradient(115deg, #123f54, #176b70 58%, #5263a6); padding: 28px max(24px, calc((100vw - 1120px) / 2)); }
      header p { margin: 6px 0 0; color: #d3e6ee; }
      main { max-width: 1120px; margin: 28px auto; padding: 0 20px; display: grid; grid-template-columns: minmax(250px, 0.75fr) minmax(0, 1.5fr); gap: 20px; }
      section { background: white; border: 1px solid #e1e7ef; border-radius: 14px; padding: 20px; box-shadow: 0 5px 20px #16304c0a; }
      h1 { margin: 0; font-size: 1.35rem; } h2 { margin: 0 0 16px; font-size: 1.05rem; }
      label { display: block; margin: 12px 0 5px; font-size: .82rem; font-weight: 650; }
      input, textarea { width: 100%; padding: 10px 11px; border: 1px solid #ccd5e1; border-radius: 8px; font: inherit; }
      textarea { min-height: 110px; resize: vertical; }
      button { border: 0; border-radius: 8px; padding: 10px 14px; color: white; background: #176b70; font: inherit; font-weight: 650; cursor: pointer; }
      button:disabled { opacity: .6; cursor: wait; }
      .form-actions, .list-heading, .ticket-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .form-actions { margin-top: 16px; }
      .muted, .ticket-meta { color: #68758a; font-size: .84rem; }
      #notice { min-height: 1.2em; color: #176b70; font-size: .85rem; }
      #tickets { display: grid; gap: 12px; margin-top: 14px; }
      .ticket { border: 1px solid #e1e7ef; border-radius: 10px; padding: 14px; }
      .ticket h3 { margin: 0; font-size: .98rem; }
      .ticket p { white-space: pre-wrap; overflow-wrap: anywhere; }
      .ticket-meta a { color: #315a76; overflow-wrap: anywhere; }
      .ticket-badges { display: flex; flex-wrap: wrap; gap: 7px; margin: 10px 0; }
      .badge { display: inline-flex; align-items: center; padding: 4px 9px; border-radius: 999px; background: #edf2f7; color: #34445a; font-size: .75rem; font-weight: 750; }
      .badge-open { background: #e6f4ef; color: #17664e; }
      .badge-closed { background: #eef0f3; color: #596579; }
      .badge-vz-account { background: #dcefe9; color: #145f4d; }
      .badge-public { background: #e8edf5; color: #40536c; }
      .ticket button { padding: 6px 10px; background: #eef4f7; color: #24485b; font-size: .8rem; }
      .ticket button:disabled { color: #667; }
      .empty { color: #68758a; text-align: center; padding: 28px 8px; }
      @media (max-width: 720px) { main { grid-template-columns: 1fr; margin-top: 16px; } header { padding: 22px 20px; } }
    </style>
  </head>
  <body>
    <header>
      <h1>VZ Support</h1>
      <p>Technician console · secure Cloudflare Access session</p>
    </header>
    <main>
      <section aria-labelledby="create-heading">
        <h2 id="create-heading">Create internal ticket</h2>
        <form id="create-form">
          <label for="customer-name">Customer name</label>
          <input id="customer-name" name="customer_name" maxlength="120" required>
          <label for="reporter-email">Contact email (optional)</label>
          <input id="reporter-email" name="reporter_email" type="email" maxlength="254">
          <label for="subject">Subject</label>
          <input id="subject" name="subject" maxlength="200" required>
          <label for="body">Details</label>
          <textarea id="body" name="body" maxlength="10000" required></textarea>
          <div class="form-actions">
            <span id="notice" role="status" aria-live="polite"></span>
            <button id="submit-button" type="submit">Create ticket</button>
          </div>
        </form>
      </section>
      <section aria-labelledby="tickets-heading">
        <div class="list-heading">
          <div>
            <h2 id="tickets-heading">Recent tickets</h2>
            <div class="muted">Showing up to 100 most recent tickets.</div>
          </div>
          <button id="refresh-button" type="button">Refresh</button>
        </div>
        <div id="tickets" aria-live="polite"><div class="empty">Loading tickets…</div></div>
      </section>
    </main>
    <script>
      const ticketsElement = document.getElementById("tickets");
      const notice = document.getElementById("notice");
      const form = document.getElementById("create-form");
      const submitButton = document.getElementById("submit-button");

      async function requestJson(path, options) {
        const response = await fetch(path, options);
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Request failed.");
        return result;
      }

      function makeTextElement(tag, className, value) {
        const element = document.createElement(tag);
        element.className = className;
        element.textContent = value || "";
        return element;
      }

      function renderTickets(tickets) {
        ticketsElement.replaceChildren();
        if (tickets.length === 0) {
          ticketsElement.append(makeTextElement("div", "empty", "No tickets yet."));
          return;
        }
        for (const ticket of tickets) {
          const card = document.createElement("article");
          card.className = "ticket";
          const heading = document.createElement("div");
          heading.className = "ticket-heading";
          const createdYear = String(ticket.created_at || "").slice(0, 4) || String(new Date().getUTCFullYear());
          const reference = "VZ-" + createdYear + "-" + String(ticket.id).padStart(6, "0");
          heading.append(makeTextElement("h3", "", reference + " · " + ticket.subject));
          const status = String(ticket.status || "open").toLowerCase();
          const badges = document.createElement("div");
          badges.className = "ticket-badges";
          const statusBadge = makeTextElement(
            "span",
            "badge " + (status === "closed" ? "badge-closed" : "badge-open"),
            status.toUpperCase()
          );
          const categoryBadge = makeTextElement(
            "span",
            "badge",
            String(ticket.category || "general").toUpperCase()
          );
          const reporterBadge = ticket.reporter_type === "vz_account"
            ? makeTextElement("span", "badge badge-vz-account", "VZ ACCOUNT" + (ticket.vz_username ? " (@" + ticket.vz_username + ")" : ""))
            : makeTextElement("span", "badge badge-public", "PUBLIC / UMUM");
          badges.append(statusBadge, categoryBadge, reporterBadge);
          card.append(heading);
          card.append(badges);
          card.append(makeTextElement("div", "ticket-meta", "Customer: " + (ticket.customer_name || "Unknown")));
          if (ticket.reporter_email) {
            card.append(makeTextElement("div", "ticket-meta", "Email: " + ticket.reporter_email));
          }
          card.append(makeTextElement("div", "ticket-meta", "Created: " + (ticket.created_at || "")));
          if (ticket.target_url) {
            let targetUrl;
            try {
              targetUrl = new URL(ticket.target_url);
            } catch {}
            if (targetUrl && ["http:", "https:"].includes(targetUrl.protocol)) {
              const target = document.createElement("a");
              target.href = targetUrl.toString();
              target.target = "_blank";
              target.rel = "noopener noreferrer";
              target.textContent = ticket.target_url;
              const targetRow = makeTextElement("div", "ticket-meta", "Reported URL: ");
              targetRow.append(target);
              card.append(targetRow);
            }
          }
          const details = document.createElement("details");
          details.append(makeTextElement("summary", "", "View report details"));
          details.append(makeTextElement("p", "", ticket.body));
          card.append(details);
          if (status === "open") {
            const closeButton = document.createElement("button");
            closeButton.type = "button";
            closeButton.textContent = "Close ticket";
            closeButton.addEventListener("click", () => closeTicket(ticket.id, closeButton));
            card.append(closeButton);
          }
          ticketsElement.append(card);
        }
      }

      async function loadTickets() {
        ticketsElement.replaceChildren(makeTextElement("div", "empty", "Loading tickets…"));
        try {
          const result = await requestJson("/api/tickets");
          renderTickets(result.tickets);
        } catch (error) {
          ticketsElement.replaceChildren(
            makeTextElement("div", "empty", error.message || "Unable to load tickets.")
          );
        }
      }

      async function closeTicket(id, button) {
        if (!confirm("Close ticket #" + id + "?")) return;
        button.disabled = true;
        try {
          await requestJson("/api/tickets/" + id + "/close", { method: "POST" });
          notice.textContent = "Ticket #" + id + " closed.";
          await loadTickets();
        } catch (error) {
          notice.textContent = error.message || "Unable to close ticket.";
          button.disabled = false;
        }
      }

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        submitButton.disabled = true;
        notice.textContent = "";
        const formData = new FormData(form);
        const payload = Object.fromEntries(formData.entries());
        try {
          const result = await requestJson("/api/tickets", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          notice.textContent = "Ticket #" + result.id + " created.";
          form.reset();
          await loadTickets();
        } catch (error) {
          notice.textContent = error.message || "Unable to create ticket.";
        } finally {
          submitButton.disabled = false;
        }
      });

      document.getElementById("refresh-button").addEventListener("click", loadTickets);
      loadTickets();
    </script>
  </body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  });
}

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}
