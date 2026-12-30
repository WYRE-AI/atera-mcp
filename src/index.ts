#!/usr/bin/env node
/**
 * Atera MCP Server
 *
 * This MCP server provides tools for interacting with the Atera RMM API.
 * It serves a flat tool list: every domain tool is listed on a fresh
 * session, with no navigation step.
 *
 * Supports both stdio and HTTP (StreamableHTTP) transports.
 * Authentication: Set ATERA_API_KEY environment variable (env mode)
 *                 or pass x-atera-api-key header (gateway mode).
 *                 Gateway mode never falls back to ATERA_API_KEY.
 * HTTP transport refuses to start unless CONDUIT_S2S_SECRET is a real
 * secret. MCP_ALLOW_INSECURE_DEV=1 is a local-only escape hatch: it logs
 * a warning and forces the listener onto 127.0.0.1. Known placeholder
 * secrets are rejected even with that flag. /health stays unauthenticated
 * and does not read credentials. stdio does not use S2S auth.
 * Rate Limit: 700 requests/minute (handled by node-atera client)
 */

import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { runWithCredentials } from "./utils/client.js";
import { createMcpServer } from "./mcp-server.js";
import { runWithServerRef, bindServerRef } from "./utils/server-ref.js";
import { isPlaceholderSecret, verifyS2sHeader, S2S_HEADER } from "./s2s-verify.js";

const LOOPBACK_HOST = "127.0.0.1";

const MIN_S2S_SECRET_LENGTH = 32;

const MISSING_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET is empty. " +
  "Set CONDUIT_S2S_SECRET to the gateway-provisioned secret (openssl rand -hex 32), " +
  "or set MCP_ALLOW_INSECURE_DEV=1 for local development only.";

const PLACEHOLDER_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET is a known placeholder. " +
  "Generate a secret with openssl rand -hex 32 and set CONDUIT_S2S_SECRET to that value.";

const SHORT_S2S_SECRET_ERROR =
  `Refusing to start HTTP transport: CONDUIT_S2S_SECRET is shorter than ${MIN_S2S_SECRET_LENGTH} characters. ` +
  "Generate a secret with openssl rand -hex 32 and set CONDUIT_S2S_SECRET to that value.";

const INSECURE_DEV_WARNING =
  "SECURITY WARNING: CONDUIT_S2S_SECRET is empty and MCP_ALLOW_INSECURE_DEV=1. " +
  "HTTP /mcp is not enforcing X-Gateway-S2S and is bound to 127.0.0.1 only. " +
  "Do not use this outside local development.";

/** True for localhost, ::1, and 127.0.0.0/8, including IPv4-mapped forms. */
function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, "$1");
  if (normalized === "localhost" || normalized === "::1") return true;
  const bare = normalized.startsWith("::ffff:")
    ? normalized.slice("::ffff:".length)
    : normalized;
  const parts = bare.split(".");
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    return false;
  }
  return parts[0] === "127";
}

/**
 * Secret for X-Gateway-S2S on /mcp. Read at HTTP startup, not module load.
 * Empty is fail-closed unless MCP_ALLOW_INSECURE_DEV=1. A known placeholder
 * always refuses to start. The secret value is never written to logs.
 */
function resolveHttpS2sSecret(): { secret: string; insecureDev: boolean } {
  const raw = (process.env.CONDUIT_S2S_SECRET ?? "").trim();
  if (isPlaceholderSecret(raw)) {
    console.error(PLACEHOLDER_S2S_SECRET_ERROR);
    process.exit(1);
  }
  if (raw && raw.length < MIN_S2S_SECRET_LENGTH) {
    console.error(SHORT_S2S_SECRET_ERROR);
    process.exit(1);
  }
  if (raw) return { secret: raw, insecureDev: false };
  if (process.env.MCP_ALLOW_INSECURE_DEV === "1") {
    console.error(INSECURE_DEV_WARNING);
    return { secret: "", insecureDev: true };
  }
  console.error(MISSING_S2S_SECRET_ERROR);
  process.exit(1);
}

/**
 * With a real secret, honor MCP_HTTP_HOST (default 127.0.0.1 when unset).
 * Without a secret the insecure-dev bypass forces 127.0.0.1, including when
 * MCP_HTTP_HOST is a wider address such as 0.0.0.0.
 */
function resolveBindHost(hasRealSecret: boolean): string {
  const configured = (process.env.MCP_HTTP_HOST ?? "").trim();
  if (hasRealSecret) return configured || LOOPBACK_HOST;
  if (configured && !isLoopbackHost(configured)) {
    console.error(
      `WARNING: MCP_HTTP_HOST=${configured} is not a loopback address. ` +
        "MCP_ALLOW_INSECURE_DEV=1 without CONDUIT_S2S_SECRET forces the listener to 127.0.0.1 only."
    );
  }
  return LOOPBACK_HOST;
}

/** First non-empty header value, or undefined when the header is missing or blank. */
function headerValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Transport configuration
 */
type TransportType = "stdio" | "http";

/**
 * Start the server with stdio transport (default)
 */
async function startStdioTransport(): Promise<void> {
  const server = createMcpServer();
  // stdio is single-session (one process = one caller), so there is no
  // concurrent tenant to isolate from — bind once for the process
  // lifetime rather than per-request. See utils/server-ref.ts.
  bindServerRef(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Atera MCP server running on stdio");
}

/**
 * Start the server with HTTP Streamable transport.
 * Each request gets a fresh Server + Transport (stateless).
 *
 * @returns The listening HTTP server. The caller owns that server and must
 * close it on shutdown. This function does not install signal handlers.
 */
export async function startHttpTransport(): Promise<HttpServer> {
  const authMode = process.env.AUTH_MODE || "env";
  if (authMode !== "env" && authMode !== "gateway") {
    console.error('Refusing to start HTTP transport: Invalid AUTH_MODE: expected "env" or "gateway".');
    process.exit(1);
  }
  const port = parseInt(process.env.MCP_HTTP_PORT || "8080", 10);
  const { secret: s2sSecret, insecureDev } = resolveHttpS2sSecret();
  const host = resolveBindHost(!insecureDev);

  const isGatewayMode = authMode === "gateway";

  const httpServer = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      // Only the path is used, so parse against a fixed base rather than the
      // client-supplied Host header. A target that still cannot be parsed (e.g. "//")
      // must answer 400, never throw out of the listener.
      let url: URL;
      try {
        url = new URL(req.url || "/", 'http://localhost');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad request' }));
        return;
      }

      // Health endpoint — unauthenticated liveness. Must not read credentials.
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            transport: "http",
            authMode: isGatewayMode ? "gateway" : "env",
            timestamp: new Date().toISOString(),
          })
        );
        return;
      }

      // MCP endpoint
      if (url.pathname === "/mcp") {
        // Empty s2sSecret is only reachable when MCP_ALLOW_INSECURE_DEV=1.
        // A configured secret is always enforced, before credential extraction.
        const s2sHeader = headerValue(req.headers[S2S_HEADER]);
        if (s2sSecret && !verifyS2sHeader(s2sHeader, s2sSecret)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
            })
          );
          return;
        }

        // In gateway mode, extract credentials and bind them to the
        // request's async context — no process.env mutation.
        const handleMcp = () => {
          const server = createMcpServer();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });

          res.on("close", () => {
            transport.close();
            server.close();
          });

          // Bind this request's server into the per-request async context
          // (not a module-level global) so elicitation helpers resolve
          // *this* server/transport even after await gaps, and never a
          // concurrent request's — see utils/server-ref.ts.
          runWithServerRef(server, () => {
            server.connect(transport).then(() => {
              transport.handleRequest(req, res);
            });
          });
        };

        if (isGatewayMode) {
          // Credentials must arrive on every request. Falling through would
          // resolve ATERA_API_KEY from the process environment, which is not
          // request-scoped.
          const apiKey = headerValue(req.headers["x-atera-api-key"]);
          if (!apiKey) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Missing credentials",
                message: "Gateway mode requires X-Atera-API-Key header",
                required: ["X-Atera-API-Key"],
              })
            );
            return;
          }
          runWithCredentials({ apiKey }, handleMcp);
        } else {
          handleMcp();
        }
        return;
      }

      // 404 for everything else
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Not found",
          endpoints: ["/mcp", "/health"],
        })
      );
    }
  );

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      console.error(`Atera MCP server listening on http://${host}:${port}/mcp`);
      console.error(
        `Health check available at http://${host}:${port}/health`
      );
      console.error(
        `Authentication mode: ${isGatewayMode ? "gateway (header-based)" : "env (environment variables)"}`
      );
      resolve();
    });
  });

  return httpServer;
}

/**
 * Log a CLI startup rejection and terminate unsuccessfully.
 * `httpServer.listen` failures reject `main()`. Logging that rejection
 * without a nonzero status lets Node exit 0 once no handles remain.
 */
export function exitOnStartupFailure(error: unknown): never {
  console.error(error);
  process.exitCode = 1;
  process.exit(1);
}

/**
 * Main entry point - selects transport based on MCP_TRANSPORT env var
 */
async function main() {
  const transportType =
    (process.env.MCP_TRANSPORT as TransportType) || "stdio";

  if (transportType === "http") {
    const httpServer = await startHttpTransport();
    const shutdown = async () => {
      console.error("Shutting down Atera MCP server...");
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } else {
    await startStdioTransport();
  }
}

// Vitest imports this module to call startHttpTransport. Skip the CLI
// entrypoint there. `node dist/index.js` still starts stdio or HTTP.
if (process.env.VITEST !== "true") {
  process.on("unhandledRejection", (reason, promise) => {
    console.error("Unhandled Rejection at:", promise, "reason:", reason);
    process.exit(1);
  });

  process.on("uncaughtException", (error) => {
    console.error("Uncaught Exception:", error);
    process.exit(1);
  });

  main().catch(exitOnStartupFailure);
}
