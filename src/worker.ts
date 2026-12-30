/**
 * Cloudflare Workers entry point for the Atera MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders always fail.
 *
 * Gateway mode requires X-Atera-API-Key on each signed request. In env mode
 * (the default), tools use ATERA_API_KEY. Listing tools and initializing
 * work without an Atera key in env mode.
 * CORS echoes only exact origins listed in CORS_ALLOWED_ORIGINS.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "./mcp-server.js";
import { isPlaceholderSecret, S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";
import { runWithCredentials } from "./utils/client.js";
import { runWithServerRef } from "./utils/server-ref.js";

export interface Env {
  ATERA_API_KEY?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Atera-API-Key",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  const origin = request.headers.get("Origin");
  if (
    origin &&
    origin !== "*" &&
    env.CORS_ALLOWED_ORIGINS?.split(",").some((entry) => entry.trim() === origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  if (
    env.CORS_ALLOWED_ORIGINS &&
    !headers.get("Vary")?.split(",").some((token) => token.trim().toLowerCase() === "origin")
  ) {
    headers.append("Vary", "Origin");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Wire up a fresh MCP server + Web Standard transport and handle one request.
 * Stateless: a new server/transport pair is created per request. The server
 * is bound to the per-request async context (not a module-level global) so
 * elicitation helpers resolve *this* request's server even after await
 * gaps, and never a concurrent request's — see utils/server-ref.ts.
 */
async function handleMcp(request: Request): Promise<Response> {
  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  return runWithServerRef(server, async () => {
    await server.connect(transport);

    try {
      return await transport.handleRequest(request);
    } finally {
      await transport.close();
      await server.close();
    }
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      isPlaceholderSecret(secret) ||
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json(
        { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
        503
      );
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401
      );
    }

    const authMode = env.AUTH_MODE || "env";
    if (authMode !== "env" && authMode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    if (authMode === "gateway") {
      const apiKey = request.headers.get("x-atera-api-key") ?? undefined;
      if (!apiKey) {
        return json(
          {
            error: "Missing credentials",
            message:
              "Gateway mode requires X-Atera-API-Key",
            required: ["X-Atera-API-Key"],
          },
          401
        );
      }
      // Bind per-request credentials to the async context for this request.
      return runWithCredentials({ apiKey }, () => handleMcp(request));
    }

    // env mode: the client falls back to ATERA_API_KEY. Bind it explicitly
    // so Worker `env` bindings are honoured (Workers do not populate
    // process.env from bindings by default).
    if (env.ATERA_API_KEY) {
      return runWithCredentials({ apiKey: env.ATERA_API_KEY }, () =>
        handleMcp(request)
      );
    }
    return handleMcp(request);
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}
