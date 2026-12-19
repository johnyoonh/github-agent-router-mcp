import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig, normalizeRepository } from "../src/config.js";

test("normalizes repositories", () => {
  assert.equal(normalizeRepository("John/Repo"), "john/repo");
  assert.throws(() => normalizeRepository("not a repo"));
});

test("requires an explicit repository allowlist", () => {
  assert.throws(
    () => loadConfig({ GITHUB_TOKEN: "token" }),
    /ALLOWED_REPOS/,
  );
  assert.throws(
    () => loadConfig({ GITHUB_TOKEN: "token", ALLOWED_REPOS: "*" }),
    /wildcard/,
  );
});

test("rejects remote bind without a trusted boundary", () => {
  assert.throws(
    () =>
      loadConfig({
        GITHUB_TOKEN: "token",
        ALLOWED_REPOS: "owner/repo",
        HOST: "0.0.0.0",
      }),
    /MCP_TRUSTED_PROXY/,
  );
});

test("accepts loopback defaults", () => {
  const config = loadConfig({
    GITHUB_TOKEN: "token",
    ALLOWED_REPOS: "Owner/Repo,owner/second",
  });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8787);
  assert.deepEqual([...config.allowedRepos].sort(), ["owner/repo", "owner/second"]);
  assert.equal(config.handOn, null);
});

function baseHandOnEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_TOKEN: "token",
    ALLOWED_REPOS: "owner/repo,owner/second",
    HANDON_ENABLED: "true",
    HANDON_ALLOWED_REPOS: "owner/repo",
    HANDON_ALLOWED_TARGETS: "workstation-a",
    HANDON_ALLOWED_TASK_CLASSES: "audit,docs",
    HANDON_BROKER_URL: "https://broker.example",
    HANDON_BROKER_SUBMIT_TOKEN: "submit-token-0123456789abcdefghijklmnopqrstuvwxyz",
    HANDON_JOB_KEY_HEX: "ab".repeat(32),
    HANDON_ROUTES_PATH: "/etc/handon/routes.json",
    HANDON_PYTHON_BIN: "/usr/bin/python3",
    HANDON_COORDINATOR_PYTHONPATH: "/opt/router/src",
    HANDON_INVENTORY_PATH: "/var/lib/handon/inventory.json",
    ...overrides,
  };
}

test("handon stays disabled by default and when explicitly false", () => {
  const config = loadConfig({
    GITHUB_TOKEN: "token",
    ALLOWED_REPOS: "owner/repo",
    HANDON_ENABLED: "false",
  });
  assert.equal(config.handOn, null);

  assert.throws(
    () =>
      loadConfig({
        GITHUB_TOKEN: "token",
        ALLOWED_REPOS: "owner/repo",
        HANDON_ENABLED: "yes",
      }),
    /HANDON_ENABLED/,
  );
});

test("handon requires explicit subset repos, targets, and supported task classes", () => {
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_ALLOWED_REPOS: "*" })),
    /wildcard/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_ALLOWED_REPOS: "owner/unlisted" })),
    /ALLOWED_REPOS/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_ALLOWED_TARGETS: "*" })),
    /wildcard/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_ALLOWED_TASK_CLASSES: "audit,deploy" })),
    /task class/,
  );
});

test("handon enforces broker URL, credentials, absolute paths, and capability source", () => {
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_BROKER_URL: "http://127.0.0.1:8788" })),
    /https:\/\//,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_BROKER_URL: "https://broker.example?token=1" })),
    /query/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_BROKER_SUBMIT_TOKEN: "short" })),
    /HANDON_BROKER_SUBMIT_TOKEN/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_JOB_KEY_HEX: "ab".repeat(16) })),
    /HANDON_JOB_KEY_HEX/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_ROUTES_PATH: "relative/routes.json" })),
    /absolute path/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_INVENTORY_PATH: undefined })),
    /HANDON_INVENTORY_PATH or HANDON_ORCA_PATH/,
  );
  assert.throws(
    () => loadConfig(baseHandOnEnv({ HANDON_ORCA_PATH: "/usr/local/bin/orca" })),
    /not both/,
  );
  assert.throws(
    () =>
      loadConfig(
        baseHandOnEnv({
          HANDON_DEFAULT_TTL_SECONDS: "7200",
          HANDON_MAX_TTL_SECONDS: "3600",
        }),
      ),
    /must not exceed/,
  );
});

test("handon accepts valid inventory_file and local_orca configurations", () => {
  const fileConfig = loadConfig(baseHandOnEnv());
  assert.ok(fileConfig.handOn);
  assert.equal(fileConfig.handOn.capabilitySource.mode, "inventory_file");
  assert.equal(fileConfig.handOn.capabilitySource.maxAgeSeconds, 900);
  assert.equal(fileConfig.handOn.brokerUrl, "https://broker.example");

  const localConfig = loadConfig(
    baseHandOnEnv({
      HANDON_INVENTORY_PATH: undefined,
      HANDON_ORCA_PATH: "/usr/local/bin/orca",
      HANDON_BROKER_URL: "http://127.0.0.1:8788/",
      HANDON_ALLOW_INSECURE_LOCALHOST: "true",
    }),
  );
  assert.ok(localConfig.handOn);
  assert.equal(localConfig.handOn.capabilitySource.mode, "local_orca");
  assert.equal(localConfig.handOn.brokerUrl, "http://127.0.0.1:8788");
});
