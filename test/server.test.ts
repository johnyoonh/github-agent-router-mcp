import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { OAuth2TokenVerifier, type JwksDocument } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import type { GitHubComment, GitHubIssue, HarnessInfo } from "../src/github.js";
import { HandOnFacade, type HandOnGitHubBackend } from "../src/handon.js";
import type {
  HandOnBrokerStatus,
  HandOnCoordinator,
  HandOnInventoryStatus,
  HandOnRouteSummary,
  HandOnSubmitResult,
} from "../src/handon-coordinator.js";
import { RouterFacade, type RouterBackend } from "../src/router.js";
import { createHttpApp, type AuditEvent } from "../src/server.js";

const BASE_NOW_MS = 1_766_200_000_000;
const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);

const { publicKey: rsaPub, privateKey: rsaPriv } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const { privateKey: wrongPriv } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const rsaJwk = {
  ...(rsaPub.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "key-rsa-1",
  use: "sig",
  alg: "RS256",
};
const JWKS: JwksDocument = { keys: [rsaJwk] };

function signJwt(
  payload: Record<string, unknown>,
  options?: {
    alg?: string;
    kid?: string;
    privateKey?: typeof rsaPriv;
  },
): string {
  const header = {
    typ: "JWT",
    alg: options?.alg ?? "RS256",
    ...(options?.kid !== undefined ? { kid: options.kid } : { kid: "key-rsa-1" }),
  };
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = Buffer.from(`${h}.${p}`, "ascii");
  const sig = sign("sha256", input, options?.privateKey ?? rsaPriv).toString("base64url");
  return `${h}.${p}.${sig}`;
}

function makeInitBody(id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.1.0" },
    },
  };
}

function makeCallToolBody(name: string, args: Record<string, unknown>, id = 2) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

class StubGitHub implements RouterBackend, HandOnGitHubBackend {
  async inspectHarness(): Promise<HarnessInfo> {
    return { ready: true, mode: "managed", routerRef: "a".repeat(40), defaultBranch: "main" };
  }
  async getRepository() {
    return { default_branch: "main", archived: false };
  }
  async getBranchHeadSha() {
    return "1".repeat(40);
  }
  async getIssue(): Promise<GitHubIssue> {
    return {
      number: 3,
      title: "Audit",
      body: "Body",
      state: "open",
      html_url: "https://github.com/owner/repo/issues/3",
      labels: [],
    };
  }
  async createIssue(): Promise<GitHubIssue> {
    return this.getIssue();
  }
  async addLabels() {}
  async addComment(): Promise<GitHubComment> {
    return { id: 1, body: "ok", html_url: "https://github.com/owner/repo/issues/3#issuecomment-1" };
  }
  async listComments(): Promise<GitHubComment[]> {
    return [];
  }
}

class StubCoordinator implements HandOnCoordinator {
  async checkInventory(): Promise<HandOnInventoryStatus> {
    return { source: "inventory_file", fresh: true, ageSeconds: 10, runtimeReady: true };
  }
  async selectRoute(): Promise<HandOnRouteSummary> {
    return { id: "r1", agent: "codex", model: "gpt-6-luna", effort: "low" };
  }
  async signAndSubmit(): Promise<HandOnSubmitResult> {
    return { job_id: "handon-123", state: "queued" };
  }
  async getStatus(): Promise<HandOnBrokerStatus> {
    return {
      id: "handon-123",
      state: "queued",
      expires_at: BASE_NOW_S + 3600,
      claimed_at: null,
      reported_at: null,
      completed_at: null,
      run_id: null,
      task_id: null,
      dispatch_id: null,
      completion_outcome: null,
      receipt_sha256: null,
      expired: false,
    };
  }
}

async function startTestServer(
  envOverrides: NodeJS.ProcessEnv = {},
  options?: { nowMs?: () => number; audits?: AuditEvent[] },
) {
  const config: AppConfig = loadConfig({
    GITHUB_TOKEN: "gh-secret-token-never-log-me",
    ALLOWED_REPOS: "owner/repo",
    MCP_ALLOWED_ORIGINS: "https://chatgpt.com",
    MCP_AUTH_MODE: "oauth2",
    MCP_OAUTH_ISSUER: "https://issuer.example",
    MCP_OAUTH_AUDIENCE: "https://mcp.example/mcp",
    MCP_OAUTH_JWKS_URI: "https://issuer.example/.well-known/jwks.json",
    MCP_OAUTH_ALLOWED_SUBJECTS: "user-alice,user-bob",
    MCP_OAUTH_REQUIRED_SCOPES: "mcp:use",
    HANDON_ENABLED: "true",
    HANDON_ALLOWED_REPOS: "owner/repo",
    HANDON_ALLOWED_TARGETS: "workstation-a",
    HANDON_ALLOWED_TASK_CLASSES: "audit",
    HANDON_BROKER_URL: "https://broker.example",
    HANDON_BROKER_SUBMIT_TOKEN: "submit-token-0123456789abcdefghijklmnopqrstuvwxyz",
    HANDON_JOB_KEY_HEX: "ab".repeat(32),
    HANDON_ROUTES_PATH: "/etc/handon/routes.json",
    HANDON_PYTHON_BIN: "/usr/bin/python3",
    HANDON_COORDINATOR_PYTHONPATH: "/opt/router/src",
    HANDON_INVENTORY_PATH: "/var/lib/handon/inventory.json",
    ...envOverrides,
  });

  const nowFn = options?.nowMs ?? (() => BASE_NOW_MS);
  const audits = options?.audits ?? [];
  const github = new StubGitHub();
  const facade = new RouterFacade(github);
  const handOn = config.handOn
    ? new HandOnFacade(github, new StubCoordinator(), config.handOn, () => Math.floor(nowFn() / 1000))
    : null;
  const verifier =
    config.auth.mode === "oauth2"
      ? new OAuth2TokenVerifier(config.auth, {
          fetchJwks: async () => JWKS,
          nowMs: nowFn,
        })
      : undefined;

  const { app, close } = createHttpApp(config, {
    facade,
    handOn,
    tokenVerifier: verifier,
    nowMs: nowFn,
    onAudit: (ev) => audits.push(ev),
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    audits,
    async stop() {
      await close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function validToken(subject = "user-alice", extra: Record<string, unknown> = {}): string {
  return signJwt({
    iss: "https://issuer.example",
    aud: "https://mcp.example/mcp",
    sub: subject,
    scope: "mcp:use",
    iat: BASE_NOW_S - 10,
    exp: BASE_NOW_S + 600,
    ...extra,
  });
}

test("OAuth 2.1 protects initialize, GET, POST, DELETE and rejects invalid issuer, audience, expiry, signature, scope, and subject", async () => {
  const srv = await startTestServer();
  try {
    // Protected resource metadata exposed when oauth2 is enabled
    const metaRes = await fetch(`${srv.baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as Record<string, unknown>;
    assert.equal(meta.resource, "https://mcp.example/mcp");

    // Missing token on POST initialize, GET, DELETE -> 401 with WWW-Authenticate
    for (const method of ["POST", "GET", "DELETE"] as const) {
      const res = await fetch(`${srv.baseUrl}/mcp`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        ...(method === "POST" ? { body: JSON.stringify(makeInitBody()) } : {}),
      });
      assert.equal(res.status, 401, `${method} without bearer must be 401`);
      assert.match(res.headers.get("www-authenticate") ?? "", /Bearer resource_metadata=/);
    }

    // Invalid issuer, audience, expired, wrong signature, missing scope, unauthorized subject
    const badCases: Array<{ label: string; token: string; expectedStatus: number }> = [
      {
        label: "wrong issuer",
        token: validToken("user-alice", { iss: "https://evil.example" }),
        expectedStatus: 401,
      },
      {
        label: "wrong audience",
        token: validToken("user-alice", { aud: "https://other.example" }),
        expectedStatus: 401,
      },
      {
        label: "expired token",
        token: validToken("user-alice", { exp: BASE_NOW_S - 120 }),
        expectedStatus: 401,
      },
      {
        label: "wrong signing key",
        token: signJwt(
          {
            iss: "https://issuer.example",
            aud: "https://mcp.example/mcp",
            sub: "user-alice",
            scope: "mcp:use",
            exp: BASE_NOW_S + 600,
          },
          { privateKey: wrongPriv },
        ),
        expectedStatus: 401,
      },
      {
        label: "missing scope",
        token: validToken("user-alice", { scope: "read:only" }),
        expectedStatus: 403,
      },
      {
        label: "unauthorized subject",
        token: validToken("user-mallory"),
        expectedStatus: 403,
      },
    ];

    for (const c of badCases) {
      const res = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${c.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(makeInitBody()),
      });
      assert.equal(res.status, c.expectedStatus, `${c.label} should return ${c.expectedStatus}`);
    }

    // Audit records must never contain raw JWTs or GitHub tokens
    const auditBlob = JSON.stringify(srv.audits);
    assert.doesNotMatch(auditBlob, /eyJ|gh-secret-token|submit-token/);
  } finally {
    await srv.stop();
  }
});

test("principal-bound sessions block cross-user session reuse on POST, GET, and DELETE, and enforce Origin and repo/target allowlists", async () => {
  const srv = await startTestServer();
  try {
    const aliceToken = validToken("user-alice");
    const bobToken = validToken("user-bob");

    // Unauthorized origin rejected with 403 even with valid token
    const badOrigin = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeInitBody()),
    });
    assert.equal(badOrigin.status, 403);

    // Alice initializes a session with allowed Origin
    const initRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        Origin: "https://chatgpt.com",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeInitBody()),
    });
    assert.equal(initRes.status, 200);
    const aliceSessionId = initRes.headers.get("mcp-session-id");
    assert.ok(aliceSessionId);

    // Bob (valid token, different principal) attempts to reuse Alice's session via POST, GET, DELETE
    const bobPost = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bobToken}`,
        "mcp-session-id": aliceSessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeCallToolBody("handon_plan", {
        repository: "owner/repo",
        issue: 3,
        target: "workstation-a",
        taskClass: "audit",
      })),
    });
    assert.equal(bobPost.status, 403);

    const bobGet = await fetch(`${srv.baseUrl}/mcp`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bobToken}`,
        "mcp-session-id": aliceSessionId,
        Accept: "text/event-stream",
      },
    });
    assert.equal(bobGet.status, 403);

    const bobDel = await fetch(`${srv.baseUrl}/mcp`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${bobToken}`,
        "mcp-session-id": aliceSessionId,
      },
    });
    assert.equal(bobDel.status, 403);

    // Alice can still use her own session, and unauthorized repo/target fail closed inside MCP tool call
    const aliceUnauthTarget = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "mcp-session-id": aliceSessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(
        makeCallToolBody("handon_plan", {
          repository: "owner/disallowed",
          issue: 3,
          target: "wrong-target",
          taskClass: "audit",
        }),
      ),
    });
    assert.equal(aliceUnauthTarget.status, 200);
    const text = await aliceUnauthTarget.text();
    assert.match(text, /unauthorized_repository/);

    // Alice can cleanly close her own session
    const aliceDel = await fetch(`${srv.baseUrl}/mcp`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "mcp-session-id": aliceSessionId,
      },
    });
    assert.equal(aliceDel.status, 200);
  } finally {
    await srv.stop();
  }
});

test("bounded sessions, idle eviction, body size limits, and loopback no-auth metadata 404", async () => {
  let currentMs = BASE_NOW_MS;
  const srv = await startTestServer(
    {
      MCP_AUTH_MODE: "none",
      MCP_MAX_SESSIONS: "1",
      MCP_SESSION_IDLE_TTL_MS: "5000",
      MCP_SESSION_MAX_TTL_MS: "10000",
      MCP_MAX_BODY_BYTES: "1024",
    },
    { nowMs: () => currentMs },
  );
  try {
    // Loopback no-auth mode must return 404 on OAuth PRMD for tunnel-client compatibility
    const prmd = await fetch(`${srv.baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(prmd.status, 404);

    // Oversized body rejected cleanly with 413
    const huge = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ pad: "x".repeat(2048) }),
    });
    assert.equal(huge.status, 413);

    // 1st session succeeds
    const s1 = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeInitBody(1)),
    });
    assert.equal(s1.status, 200);
    const s1Id = s1.headers.get("mcp-session-id");
    assert.ok(s1Id);

    // 2nd concurrent session blocked at capacity (503)
    const s2 = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeInitBody(2)),
    });
    assert.equal(s2.status, 503);

    // Advance clock past idle TTL -> s1 evicted (404), new session allowed again (200)
    currentMs += 6000;
    const stalePost = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "mcp-session-id": s1Id,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeCallToolBody("router_status", { repository: "owner/repo", number: 1 })),
    });
    assert.equal(stalePost.status, 404);

    const s3 = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(makeInitBody(3)),
    });
    assert.equal(s3.status, 200);
  } finally {
    await srv.stop();
  }
});
