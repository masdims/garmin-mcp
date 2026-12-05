/**
 * Single-owner OAuth consent page.
 *
 * Cloudflare Zero Trust is optional: /authorize is protected with HTTP Basic
 * authentication using Worker secrets. The MCP resource endpoints remain
 * public and are protected by the OAuth 2.1 access tokens issued by this Worker.
 * The consent helpers keep the form unforgeable and unframeable; see
 * node_modules/@cloudflare/workers-oauth-provider/docs/consent-page.md.
 */
import { AuthorizationError, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";

export const SCOPE = "garmin:read";
export const OWNER_ID = "owner";

export async function handleAuthorize(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const authenticationFailure = await authenticateOwner(request, env);
  if (authenticationFailure) return authenticationFailure;

  try {
    return request.method === "POST" ? await submit(request, env) : await show(request, env);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return page("Cannot authorize", escape(error.description), 400);
    if (error instanceof CimdFetchError) return page("Cannot authorize", "The application could not be verified.", 400);
    throw error;
  }
}

/**
 * Protect only the human-facing consent endpoint. Use a strong, unique password
 * (32+ random characters) stored as a Worker Secret, never in Git or a URL.
 * HTTP Basic is carried by the browser for both the consent GET and its POST.
 */
async function authenticateOwner(request: Request, env: Env): Promise<Response | null> {
  const expectedUser = env.OWNER_AUTH_USERNAME;
  const expectedPassword = env.OWNER_AUTH_PASSWORD;

  // Fail closed if the owner credentials have not been configured yet.
  if (!expectedUser || !expectedPassword || expectedPassword.length < 32) {
    return page(
      "Owner authentication not configured",
      "Set OWNER_AUTH_USERNAME and a strong OWNER_AUTH_PASSWORD (at least 32 characters) as Worker Secrets.",
      503,
    );
  }

  const authorization = request.headers.get("Authorization") ?? "";
  if (!/^Basic\s+/i.test(authorization)) return basicChallenge();

  let decoded: string;
  try {
    const encoded = authorization.replace(/^Basic\s+/i, "").trim();
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return basicChallenge();
  }

  const separator = decoded.indexOf(":");
  if (separator < 1) return basicChallenge();

  const suppliedUser = decoded.slice(0, separator);
  const suppliedPassword = decoded.slice(separator + 1);
  const [userMatches, passwordMatches] = await Promise.all([
    timingSafeEqual(suppliedUser, expectedUser),
    timingSafeEqual(suppliedPassword, expectedPassword),
  ]);

  return userMatches && passwordMatches ? null : basicChallenge();
}

/** Compare fixed-length SHA-256 digests rather than returning on first mismatch. */
async function timingSafeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const a = new Uint8Array(leftDigest);
  const b = new Uint8Array(rightDigest);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function basicChallenge(): Response {
  return new Response("Owner authentication required.", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Garmin MCP Owner Approval", charset="UTF-8"',
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

async function show(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  consent.headers.set("Cache-Control", "no-store");
  return new Response(consentPage(details, consent.handle), { headers: consent.headers });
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

function consentPage(details: ConsentDescription, handle: string): string {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This application registered itself; its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? "<p class=warn>Access will be sent to an application on this computer. Continue only if you just started connecting from it.</p>"
    : "";
  return html(
    `Authorize ${name}`,
    `<h1>Give ${name} access?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${loopback}
<p>It will be able to <strong>read</strong> your Garmin Connect data (activities, sleep, health). It cannot change anything.</p>
<p class=muted>Authenticated as the Garmin MCP owner.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <div class=actions>
    <button name="decision" value="approve">Allow</button>
    <button name="decision" value="deny" class=secondary>Deny</button>
  </div>
</form>`,
  );
}

function page(title: string, body: string, status: number): Response {
  return new Response(html(escape(title), `<h1>${escape(title)}</h1><p>${body}</p>`), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-store",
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
