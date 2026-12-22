/**
 * The OAuth authorization page. This server has exactly one user: the owner.
 * A hostname-based Cloudflare Access application protects /authorize.
 *
 * Note: Workers with Static Assets are invoked through Cloudflare's internal
 * assets router, which does not forward ctx.access. For production requests we
 * therefore verify the signed Cf-Access-Jwt-Assertion header against the
 * account's rotating Access JWKS, issuer and application AUD.
 */
import { AuthorizationError, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";

export const SCOPE = "garmin:read";
export const WORKOUT_WRITE_SCOPE = "garmin:workouts:write";
export const OWNER_ID = "owner";

type AccessIdentity = { email?: unknown };
type AccessContext = {
  aud?: string;
  getIdentity: () => Promise<AccessIdentity | null | undefined>;
};
type AccessClaims = {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  email?: string;
};
type AccessJwk = JsonWebKey & { kid?: string; alg?: string; use?: string };
type AccessJwksCache = { url: string; keys: AccessJwk[]; expiresAt: number };

let accessJwksCache: AccessJwksCache | undefined;
const ACCESS_JWKS_CACHE_MS = 60 * 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 60;

export async function handleAuthorize(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const identity = await authenticateAccess(request, env, ctx);
  if (!identity) {
    return page(
      "Access required",
      "Sign in through Cloudflare Access to authorize clients. If you have already signed in, reload this page.",
      403,
    );
  }

  try {
    return request.method === "POST" ? await submit(request, env) : await show(request, env, identity);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return page("Cannot authorize", escape(error.description), 400);
    if (error instanceof CimdFetchError) return page("Cannot authorize", "The application could not be verified.", 400);
    throw error;
  }
}

/**
 * Prefer the native ctx.access identity when available (e.g. without Static
 * Assets). With Static Assets, Cloudflare documents that ctx.access is not
 * propagated through its internal router, so validate the signed JWT header.
 */
async function authenticateAccess(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<AccessIdentity | null> {
  if (!env.ACCESS_AUD) return null;

  const access = (ctx as ExecutionContext & { access?: AccessContext }).access;
  if (access) {
    if (access.aud !== env.ACCESS_AUD) return null;
    const identity = await access.getIdentity();
    return identity && typeof identity.email === "string" ? identity : {};
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.ACCESS_TEAM_DOMAIN) return null;

  try {
    return await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown validation error";
    console.warn("[garmin-mcp] Cloudflare Access JWT rejected", { message });
    return null;
  }
}

async function verifyAccessJwt(token: string, teamDomainValue: string, expectedAudience: string): Promise<AccessIdentity> {
  if (token.length > 16_384) throw new Error("Access JWT is too large");

  const teamUrl = new URL(teamDomainValue);
  if (teamUrl.protocol !== "https:" || !teamUrl.hostname.endsWith(".cloudflareaccess.com") ||
      teamUrl.pathname !== "/" || teamUrl.search || teamUrl.hash) {
    throw new Error("ACCESS_TEAM_DOMAIN must be an HTTPS Cloudflare Access team domain");
  }
  const teamDomain = teamUrl.origin;
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed Access JWT");

  const header = decodeJwtPart<{ alg?: string; kid?: string }>(parts[0]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported Access JWT signing header");

  let jwk = await findAccessJwk(teamDomain, header.kid, false);
  if (!jwk) jwk = await findAccessJwk(teamDomain, header.kid, true);
  if (!jwk) throw new Error("Access signing key was not found");

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signingInput = new TextEncoder().encode(parts[0] + "." + parts[1]);
  const signature = decodeBase64Url(parts[2]);
  const validSignature = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signingInput);
  if (!validSignature) throw new Error("Access JWT signature is invalid");

  const claims = decodeJwtPart<AccessClaims>(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];

  if (claims.iss !== teamDomain) throw new Error("Access JWT issuer does not match the configured team domain");
  if (!audiences.includes(expectedAudience)) throw new Error("Access JWT audience does not match this application");
  if (typeof claims.exp !== "number" || claims.exp <= now - CLOCK_TOLERANCE_SECONDS) {
    throw new Error("Access JWT has expired or has no expiry");
  }
  if (typeof claims.nbf === "number" && claims.nbf > now + CLOCK_TOLERANCE_SECONDS) {
    throw new Error("Access JWT is not active yet");
  }

  return { email: typeof claims.email === "string" ? claims.email : undefined };
}

async function findAccessJwk(teamDomain: string, kid: string, forceRefresh: boolean): Promise<AccessJwk | null> {
  const url = teamDomain + "/cdn-cgi/access/certs";
  const now = Date.now();

  if (forceRefresh || !accessJwksCache || accessJwksCache.url !== url || accessJwksCache.expiresAt <= now) {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Could not retrieve Cloudflare Access signing keys");
    const data = await response.json() as { keys?: AccessJwk[] };
    if (!Array.isArray(data.keys) || data.keys.length === 0) {
      throw new Error("Cloudflare Access returned no signing keys");
    }
    accessJwksCache = {
      url,
      keys: data.keys,
      expiresAt: now + ACCESS_JWKS_CACHE_MS,
    };
  }

  return accessJwksCache.keys.find((key) => key.kid === kid && key.kty === "RSA" && (!key.alg || key.alg === "RS256") && (!key.use || key.use === "sig")) ?? null;
}

function decodeJwtPart<T>(part: string): T {
  const bytes = decodeBase64Url(part);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function show(request: Request, env: Env, identity: AccessIdentity): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  const email = typeof identity.email === "string" ? identity.email : undefined;
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(consentPage(details, consent.handle, email), { headers: consent.headers });
}

async function submit(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: OWNER_ID,
    metadata: {},
    scope: [SCOPE],
    props: {},
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

function consentPage(details: ConsentDescription, handle: string, email: string | undefined): string {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This application registered itself; its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? "<p class=warn>Access will be sent to an application on this computer. Continue only if you just started connecting from it.</p>"
    : "";
  const signedIn = email ? `<p class=muted>Signed in as ${escape(email)}.</p>` : "";
  return html(
    `Authorize ${name}`,
    `<h1>Give ${name} access?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${loopback}
<p>It will be able to <strong>read</strong> your Garmin Connect data (activities, sleep, health). It cannot change anything.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <div class=actions>
    <button name="decision" value="approve">Allow</button>
    <button name="decision" value="deny" class=secondary>Deny</button>
  </div>
</form>
${signedIn}`,
  );
}

function page(title: string, body: string, status: number): Response {
  return new Response(html(escape(title), `<h1>${escape(title)}</h1><p>${body}</p>`), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    },
  });
}

function html(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 28rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  .actions { display: flex; gap: .75rem; margin-top: 1.5rem; }
  button { padding: .6rem 1.2rem; font: inherit; border-radius: .4rem; border: 1px solid; cursor: pointer; }
  .secondary { background: transparent; }
  .warn { padding: .75rem; border-left: 4px solid orange; }
  .muted { opacity: .7; font-size: .9rem; margin-top: 2rem; }
</style>
${body}
</html>`;
}

export function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
