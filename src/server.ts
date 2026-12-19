import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  OAuth2TokenVerifier,
  OAuthAuthError,
  buildProtectedResourceMetadata,
  type AuthenticatedPrincipal,
} from "./auth.js";
import { loadConfig, type AppConfig } from "./config.js";
import { GitHubClient } from "./github.js";
import { HandOnFacade } from "./handon.js";
import { SubprocessHandOnCoordinator } from "./handon-coordinator.js";
import { createMcpServer } from "./mcp.js";
import { RouterFacade } from "./router.js";

export interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  principal: string;
  createdAtMs: number;
  lastActivityAtMs: number;
}

export interface AuditEvent {
  ts: string;
  event: string;
  method: string;
  path: string;
  status: number;
  principalHash: string | null;
  sessionIdPrefix: string | null;
  reason?: string;
}

export interface HttpAppDependencies {
  facade?: RouterFacade;
  handOn?: HandOnFacade | null;
  tokenVerifier?: Pick<OAuth2TokenVerifier, "verifyBearerHeader">;
  nowMs?: () => number;
  onAudit?: (event: AuditEvent) => void;
}

const LOOPBACK_PRINCIPAL = "loopback-tunnel";

function hashPrincipal(principal: string | null | undefined): string | null {
  if (!principal) {
    return null;
  }
  return createHash("sha256").update(principal).digest("hex").slice(0, 12);
}

function sessionPrefix(id: string | undefined): string | null {
  if (!id) {
    return null;
  }
  return id.slice(0, 8);
}

function sessionId(req: Request): string | undefined {
  const value = req.header("mcp-session-id");
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 128) {
    return undefined;
  }
  return trimmed;
}

function formatWwwAuthenticate(config: AppConfig, error: OAuthAuthError): string {
  if (config.auth.mode !== "oauth2") {
    return `Bearer error="${error.oauthError}"`;
  }
  const metadataUrl = `${config.auth.resourceUrl}/.well-known/oauth-protected-resource`;
  const scopePart =
    error.oauthError === "insufficient_scope"
      ? `, scope="${[...config.auth.requiredScopes].join(" ")}"`
      : "";
  return `Bearer resource_metadata="${metadataUrl}", error="${error.oauthError}"${scopePart}`;
}

export function createHttpApp(config: AppConfig, deps: HttpAppDependencies = {}) {
  const app = express();
  app.disable("x-powered-by");

  const nowMs = deps.nowMs ?? (() => Date.now());
  const emitAudit =
    deps.onAudit ??
    ((event: AuditEvent) => {
      console.log(JSON.stringify(event));
    });

  const audit = (
    req: Request,
    event: string,
    status: number,
    principal: string | null,
    reason?: string,
  ) => {
    emitAudit({
      ts: new Date(nowMs()).toISOString(),
      event,
      method: req.method,
      path: req.path,
      status,
      principalHash: hashPrincipal(principal),
      sessionIdPrefix: sessionPrefix(sessionId(req)),
      ...(reason ? { reason } : {}),
    });
  };

  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" || req.path !== "/mcp") {
      const timer = setTimeout(() => {
        if (!res.headersSent) {
          audit(req, "request_timeout", 504, null, "request_timeout");
          res.status(504).json({ error: "MCP request timed out" });
        }
      }, config.limits.requestTimeoutMs);
      timer.unref?.();
      res.on("finish", () => clearTimeout(timer));
      res.on("close", () => clearTimeout(timer));
    }
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.header("origin");
    if (!origin) {
      next();
      return;
    }
    if (!config.allowedOrigins.has(origin)) {
      audit(req, "origin_denied", 403, null, "origin_not_allowed");
      res.status(403).json({ error: "origin is not allowed" });
      return;
    }
    next();
  });

  app.use(express.json({ limit: config.limits.maxBodyBytes }));

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (!err) {
      next();
      return;
    }
    const status = (err as { status?: number; type?: string })?.status;
    const type = (err as { type?: string })?.type;
    if (status === 413 || type === "entity.too.large") {
      audit(req, "body_too_large", 413, null, "payload_too_large");
      res.status(413).json({ error: "request body too large" });
      return;
    }
    if (status === 400 || type === "entity.parse.failed") {
      audit(req, "invalid_json", 400, null, "invalid_json");
      res.status(400).json({ error: "invalid JSON request body" });
      return;
    }
    audit(req, "request_error", 500, null, "middleware_error");
    res.status(500).json({ error: "MCP request failed" });
  });

  const github = deps.facade && deps.handOn !== undefined ? null : new GitHubClient(config);
  const facade = deps.facade ?? new RouterFacade(github!);
  const handOn =
    deps.handOn !== undefined
      ? deps.handOn
      : config.handOn
        ? new HandOnFacade(
            github!,
            new SubprocessHandOnCoordinator(config.handOn),
            config.handOn,
          )
        : null;

  const verifier =
    deps.tokenVerifier ??
    (config.auth.mode === "oauth2" ? new OAuth2TokenVerifier(config.auth, { nowMs }) : null);

  const sessions = new Map<string, SessionEntry>();

  const isSessionExpired = (entry: SessionEntry, now: number): boolean => {
    if (now - entry.lastActivityAtMs > config.limits.sessionIdleTtlMs) {
      return true;
    }
    if (now - entry.createdAtMs > config.limits.sessionMaxTtlMs) {
      return true;
    }
    return false;
  };

  const evictExpiredSessions = (): void => {
    const now = nowMs();
    for (const [id, entry] of sessions.entries()) {
      if (isSessionExpired(entry, now)) {
        sessions.delete(id);
        void entry.transport.close().catch(() => {});
        void entry.server.close().catch(() => {});
      }
    }
  };

  const sweepIntervalMs = Math.min(
    60000,
    Math.max(1000, Math.floor(config.limits.sessionIdleTtlMs / 2)),
  );
  const sweepTimer = setInterval(evictExpiredSessions, sweepIntervalMs);
  sweepTimer.unref?.();

  const closeAll = async (): Promise<void> => {
    clearInterval(sweepTimer);
    const entries = [...sessions.values()];
    sessions.clear();
    await Promise.all(
      entries.map(async (entry) => {
        await entry.transport.close().catch(() => {});
        await entry.server.close().catch(() => {});
      }),
    );
  };

  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      service: "github-agent-router-mcp",
      version: "0.1.0",
    });
  });

  if (config.auth.mode === "oauth2") {
    const metadata = buildProtectedResourceMetadata(config.auth);
    app.get("/.well-known/oauth-protected-resource", (_req, res) => {
      res.json(metadata);
    });
    app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
      res.json(metadata);
    });
  }

  const authenticate = async (
    req: Request,
    res: Response,
  ): Promise<AuthenticatedPrincipal | null> => {
    if (config.auth.mode === "none") {
      return {
        subject: LOOPBACK_PRINCIPAL,
        scopes: [],
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    }
    try {
      return await verifier!.verifyBearerHeader(req.header("authorization"));
    } catch (error) {
      const authErr =
        error instanceof OAuthAuthError
          ? error
          : new OAuthAuthError(401, "invalid_token", "authentication failed");
      audit(req, "auth_denied", authErr.status, null, authErr.oauthError);
      res.setHeader("WWW-Authenticate", formatWwwAuthenticate(config, authErr));
      res.status(authErr.status).json({ error: authErr.message });
      return null;
    }
  };

  const resolveOwnedSession = (
    req: Request,
    res: Response,
    id: string,
    principal: string,
  ): SessionEntry | null => {
    evictExpiredSessions();
    const entry = sessions.get(id);
    if (!entry) {
      audit(req, "session_not_found", 404, principal, "unknown_session");
      res.status(404).json({ error: "unknown MCP session" });
      return null;
    }
    if (entry.principal !== principal) {
      audit(req, "session_principal_mismatch", 403, principal, "cross_user_session_reuse");
      res.status(403).json({ error: "session does not belong to authenticated principal" });
      return null;
    }
    entry.lastActivityAtMs = nowMs();
    return entry;
  };

  app.post("/mcp", async (req, res) => {
    const authPrincipal = await authenticate(req, res);
    if (!authPrincipal) {
      return;
    }

    try {
      const existingId = sessionId(req);
      if (existingId) {
        const entry = resolveOwnedSession(req, res, existingId, authPrincipal.subject);
        if (!entry) {
          return;
        }
        await entry.transport.handleRequest(req, res, req.body);
        audit(req, "mcp_post", res.statusCode, authPrincipal.subject);
        return;
      }

      if (!isInitializeRequest(req.body)) {
        audit(req, "missing_session", 400, authPrincipal.subject, "missing_session_id");
        res.status(400).json({
          error: "missing MCP session id; initialize the connection first",
        });
        return;
      }

      evictExpiredSessions();
      if (sessions.size >= config.limits.maxSessions) {
        audit(req, "session_limit_reached", 503, authPrincipal.subject, "max_sessions");
        res.status(503).json({ error: "maximum active MCP sessions reached" });
        return;
      }

      const server = createMcpServer(facade, handOn);
      let initializedId: string | undefined;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          initializedId = id;
          const now = nowMs();
          sessions.set(id, {
            server,
            transport,
            principal: authPrincipal.subject,
            createdAtMs: now,
            lastActivityAtMs: now,
          });
        },
      });
      transport.onclose = () => {
        if (initializedId) {
          sessions.delete(initializedId);
        }
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      audit(req, "mcp_initialize", res.statusCode, authPrincipal.subject);
    } catch {
      audit(req, "mcp_error", 500, authPrincipal.subject, "internal_error");
      if (!res.headersSent) {
        res.status(500).json({ error: "MCP request failed" });
      }
    }
  });

  const handleExistingSession = async (req: Request, res: Response) => {
    const authPrincipal = await authenticate(req, res);
    if (!authPrincipal) {
      return;
    }

    const id = sessionId(req);
    if (!id) {
      audit(req, "missing_session", 400, authPrincipal.subject, "missing_session_id");
      res.status(400).json({ error: "missing mcp-session-id header" });
      return;
    }

    const entry = resolveOwnedSession(req, res, id, authPrincipal.subject);
    if (!entry) {
      return;
    }

    try {
      await entry.transport.handleRequest(req, res);
      audit(
        req,
        req.method === "DELETE" ? "mcp_delete" : "mcp_get",
        res.statusCode,
        authPrincipal.subject,
      );
    } catch {
      audit(req, "mcp_error", 500, authPrincipal.subject, "internal_error");
      if (!res.headersSent) {
        res.status(500).json({ error: "MCP request failed" });
      }
    }
  };

  app.get("/mcp", handleExistingSession);
  app.delete("/mcp", handleExistingSession);

  return { app, sessions, close: closeAll };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { app, close } = createHttpApp(config);
  const server = app.listen(config.port, config.host, () => {
    console.log(
      `github-agent-router-mcp listening on http://${config.host}:${config.port}/mcp (auth=${config.auth.mode})`,
    );
  });
  const shutdown = () => {
    void close().finally(() => {
      server.close(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
