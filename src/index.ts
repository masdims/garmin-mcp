/**
 * Garmin Connect MCP server on Cloudflare Workers.
 *
 * - /mcp        Streamable HTTP MCP endpoint, protected by OAuth 2.1.
 * - /authorize  Consent page where the owner approves an MCP client, protected
 *               by Cloudflare Access.
 * - OAuth metadata, token, registration and revocation endpoints are served by
 *   OAuthProvider.
 */
import { OAuthProvider, insufficientScope, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { SCOPE, WORKOUT_WRITE_SCOPE, handleAuthorize } from "./auth/authorize";
import { SERVER_INFO, createServer } from "./mcp/server";

const MCP_ROUTE = "/mcp";
const DAY_S = 86_400;

function describeError(error: unknown) {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

const mcpHandler = createMcpHandler(() => {
  console.log("[garmin-mcp] creating MCP server", {
    hasGarminApiKey: Boolean(env.GARMIN_API_KEY),
    hasOAuthKv: Boolean(env.OAUTH_KV),
    timezone: env.TIMEZONE || "UTC",
  });
  try {
    return createServer(env);
  } catch (error) {
    console.error("[garmin-mcp] MCP server factory failed", describeError(error));
    throw error;
  }
}, { route: MCP_ROUTE });

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const auth = (ctx as OAuthResourceContext<unknown>).auth;
      if (!auth) {
        console.error("[garmin-mcp] OAuthProvider did not attach auth context", {
          method: request.method,
          path: new URL(request.url).pathname,
        });
        return Response.json({ error: "missing_oauth_context" }, { status: 500 });
      }

      if (!Array.isArray(auth.scope)) {
        console.error("[garmin-mcp] OAuth auth context has an unexpected scope shape", {
          scopeType: typeof auth.scope,
          scopeIsArray: Array.isArray(auth.scope),
        });
        return Response.json({ error: "invalid_oauth_scope_context" }, { status: 500 });
      }

      if (!auth.scope.includes(SCOPE)) return insufficientScope(auth, [SCOPE]);

      // Require explicit write consent only for the two upload-bridge tools.
      // The MCP server remains usable with the read-only scope for every other tool.
      if (request.method === "POST" && !auth.scope.includes(WORKOUT_WRITE_SCOPE)) {
        const payload = await request.clone().json().catch(() => null) as
          | { method?: string; params?: { name?: string } }
          | Array<{ method?: string; params?: { name?: string } }>
          | null;
        const rpcMessages = Array.isArray(payload) ? payload : payload ? [payload] : [];
        const requestsWorkoutWrite = rpcMessages.some((rpc) =>
          rpc.method === "tools/call" &&
          (rpc.params?.name === "runlab_training_upload_status" ||
            rpc.params?.name === "runlab_upload_training_session"),
        );
        if (requestsWorkoutWrite) return insufficientScope(auth, [WORKOUT_WRITE_SCOPE]);
      }
      const response = await mcpHandler(request, env, ctx);
      if (response.status >= 500) {
        const responseBody = await response.clone().text().catch(() => "");
        console.error("[garmin-mcp] MCP handler returned HTTP 5xx", {
          status: response.status,
          method: request.method,
          path: new URL(request.url).pathname,
          contentType: response.headers.get("content-type"),
          responseBody: responseBody.slice(0, 2000),
        });
      }
      return response;
    } catch (error) {
      console.error("[garmin-mcp] API handler threw", describeError(error));
      return Response.json({ error: "mcp_api_handler_failed" }, { status: 500 });
    }
  },
};

const defaultHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return handleAuthorize(request, env, ctx);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        name: SERVER_INFO.title,
        version: SERVER_INFO.version,
        app: url.origin,
        mcp: `${url.origin}${MCP_ROUTE}`,
        status: "ok",
      });
    }

    // Serve the RunLab web app from the same Worker origin as the MCP endpoint.
    // This keeps OAuth redirects and browser-to-MCP requests same-origin.
    const assets = (env as unknown as {
      ASSETS?: { fetch: (request: Request) => Promise<Response> };
    }).ASSETS;
    if (!assets) return new Response("Web app assets are not configured.", { status: 503 });

    const assetResponse = await assets.fetch(request);
    const headers = new Headers(assetResponse.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/oauth/callback") {
      headers.set("Cache-Control", "no-cache");
      headers.set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
      );
      headers.set("X-Frame-Options", "DENY");
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};

/**
 * The OAuth resource must be this server's exact public URL. Deriving it from
 * the request origin lets the same Worker serve workers.dev, a custom domain and
 * `wrangler dev` without configuration; tokens stay bound to the origin that
 * issued them.
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_ROUTE,
      apiHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE, WORKOUT_WRITE_SCOPE, "offline_access"],
      requiredScopes: [SCOPE],
      resourceMetadata: { resource: `${origin}${MCP_ROUTE}`, resource_name: SERVER_INFO.title },
      accessTokenTTL: 3600,
      // Clients stay connected while used at least once a month, for up to a year.
      refreshTokenTTL: 365 * DAY_S,
      refreshTokenIdleTTL: 30 * DAY_S,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request, env, ctx) {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
