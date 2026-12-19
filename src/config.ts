import { isAbsolute } from "node:path";

export const HANDON_TASK_CLASSES = [
  "audit",
  "docs",
  "implementation",
  "security",
  "device",
] as const;

export type HandOnTaskClass = (typeof HANDON_TASK_CLASSES)[number];

export type HandOnCapabilitySource =
  | { mode: "inventory_file"; inventoryPath: string; maxAgeSeconds: number }
  | { mode: "local_orca"; orcaPath: string };

export interface HandOnConfig {
  allowedRepos: Map<string, string>;
  allowedTargets: Set<string>;
  allowedTaskClasses: Set<HandOnTaskClass>;
  brokerUrl: string;
  brokerSubmitToken: string;
  jobKeyHex: string;
  routesPath: string;
  pythonBin: string;
  coordinatorPythonPath: string;
  capabilitySource: HandOnCapabilitySource;
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
  commandTimeoutMs: number;
  allowInsecureLocalhost: boolean;
}

export interface AppConfig {
  githubToken: string;
  allowedRepos: Set<string>;
  host: string;
  port: number;
  allowedOrigins: Set<string>;
  trustedProxy: boolean;
  routerRepository: string;
  routerWorkflowPath: string;
  handOn: HandOnConfig | null;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.:/-]{1,160}$/;
const BROKER_TOKEN_RE = /^[A-Za-z0-9._~-]{32,256}$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const TASK_CLASS_SET = new Set<string>(HANDON_TASK_CLASSES);

export function normalizeRepository(value: string): string {
  const repo = value.trim();
  if (!REPO_RE.test(repo)) {
    throw new Error(`invalid repository name: ${value}`);
  }
  return repo.toLowerCase();
}

function splitCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function parseIntInRange(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  name: string,
): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return defaultValue;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function requireAbsolutePath(value: string | undefined, name: string): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error(`${name} must be an absolute path`);
  }
  return trimmed;
}

function validateBrokerUrl(raw: string | undefined, allowInsecureLocalhost: boolean): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new Error("HANDON_BROKER_URL is required when HANDON_ENABLED=true");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("HANDON_BROKER_URL must be a valid URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("HANDON_BROKER_URL must not include credentials, query strings, or fragments");
  }
  if (parsed.protocol === "https:") {
    return trimmed.replace(/\/+$/, "");
  }
  if (
    allowInsecureLocalhost &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  ) {
    return trimmed.replace(/\/+$/, "");
  }
  throw new Error("HANDON_BROKER_URL must use https://");
}

function loadHandOnConfig(
  env: NodeJS.ProcessEnv,
  globalAllowedRepos: Set<string>,
): HandOnConfig | null {
  const enabledRaw = (env.HANDON_ENABLED ?? "").trim();
  if (!enabledRaw || enabledRaw === "false") {
    return null;
  }
  if (enabledRaw !== "true") {
    throw new Error("HANDON_ENABLED must be 'true' or 'false'");
  }

  const rawRepos = splitCsv(env.HANDON_ALLOWED_REPOS);
  if (rawRepos.length === 0) {
    throw new Error("HANDON_ALLOWED_REPOS must contain at least one explicit owner/repo");
  }
  if (rawRepos.includes("*")) {
    throw new Error("HANDON_ALLOWED_REPOS does not support wildcard access");
  }
  const allowedRepos = new Map<string, string>();
  for (const rawRepo of rawRepos) {
    const normalized = normalizeRepository(rawRepo);
    if (!globalAllowedRepos.has(normalized)) {
      throw new Error(
        `HANDON_ALLOWED_REPOS entry ${normalized} must also be present in ALLOWED_REPOS`,
      );
    }
    const existing = allowedRepos.get(normalized);
    if (existing && existing !== rawRepo) {
      throw new Error(`HANDON_ALLOWED_REPOS contains conflicting casing for ${normalized}`);
    }
    allowedRepos.set(normalized, rawRepo);
  }

  const rawTargets = splitCsv(env.HANDON_ALLOWED_TARGETS);
  if (rawTargets.length === 0) {
    throw new Error("HANDON_ALLOWED_TARGETS must contain at least one explicit target");
  }
  if (rawTargets.includes("*")) {
    throw new Error("HANDON_ALLOWED_TARGETS does not support wildcard access");
  }
  for (const target of rawTargets) {
    if (!SAFE_ID_RE.test(target)) {
      throw new Error(`invalid HandOn target: ${target}`);
    }
  }
  const allowedTargets = new Set(rawTargets);

  const rawClasses = splitCsv(env.HANDON_ALLOWED_TASK_CLASSES);
  if (rawClasses.length === 0) {
    throw new Error("HANDON_ALLOWED_TASK_CLASSES must contain at least one supported task class");
  }
  const allowedTaskClasses = new Set<HandOnTaskClass>();
  for (const cls of rawClasses) {
    if (!TASK_CLASS_SET.has(cls)) {
      throw new Error(`unsupported HandOn task class: ${cls}`);
    }
    allowedTaskClasses.add(cls as HandOnTaskClass);
  }

  const insecureRaw = (env.HANDON_ALLOW_INSECURE_LOCALHOST ?? "").trim();
  if (insecureRaw && insecureRaw !== "true" && insecureRaw !== "false") {
    throw new Error("HANDON_ALLOW_INSECURE_LOCALHOST must be 'true' or 'false'");
  }
  const allowInsecureLocalhost = insecureRaw === "true";

  const brokerUrl = validateBrokerUrl(env.HANDON_BROKER_URL, allowInsecureLocalhost);

  const brokerSubmitToken = (env.HANDON_BROKER_SUBMIT_TOKEN ?? "").trim();
  if (!BROKER_TOKEN_RE.test(brokerSubmitToken)) {
    throw new Error("HANDON_BROKER_SUBMIT_TOKEN must be a valid high-entropy token (32-256 safe chars)");
  }

  const jobKeyHex = (env.HANDON_JOB_KEY_HEX ?? "").trim();
  if (jobKeyHex.length < 64 || jobKeyHex.length % 2 !== 0 || !HEX_RE.test(jobKeyHex)) {
    throw new Error("HANDON_JOB_KEY_HEX must be an even-length hex key of at least 32 bytes");
  }

  const routesPath = requireAbsolutePath(env.HANDON_ROUTES_PATH, "HANDON_ROUTES_PATH");
  const pythonBin = requireAbsolutePath(env.HANDON_PYTHON_BIN, "HANDON_PYTHON_BIN");
  const coordinatorPythonPath = requireAbsolutePath(
    env.HANDON_COORDINATOR_PYTHONPATH,
    "HANDON_COORDINATOR_PYTHONPATH",
  );

  const inventoryPathRaw = (env.HANDON_INVENTORY_PATH ?? "").trim();
  const orcaPathRaw = (env.HANDON_ORCA_PATH ?? "").trim();
  if (inventoryPathRaw && orcaPathRaw) {
    throw new Error("configure either HANDON_INVENTORY_PATH or HANDON_ORCA_PATH, not both");
  }
  if (!inventoryPathRaw && !orcaPathRaw) {
    throw new Error("HANDON_INVENTORY_PATH or HANDON_ORCA_PATH is required when HANDON_ENABLED=true");
  }

  let capabilitySource: HandOnCapabilitySource;
  if (inventoryPathRaw) {
    const inventoryPath = requireAbsolutePath(inventoryPathRaw, "HANDON_INVENTORY_PATH");
    const maxAgeSeconds = parseIntInRange(
      env.HANDON_INVENTORY_MAX_AGE_SECONDS,
      900,
      1,
      86400,
      "HANDON_INVENTORY_MAX_AGE_SECONDS",
    );
    capabilitySource = { mode: "inventory_file", inventoryPath, maxAgeSeconds };
  } else {
    const orcaPath = requireAbsolutePath(orcaPathRaw, "HANDON_ORCA_PATH");
    capabilitySource = { mode: "local_orca", orcaPath };
  }

  const defaultTtlSeconds = parseIntInRange(
    env.HANDON_DEFAULT_TTL_SECONDS,
    3600,
    60,
    86400,
    "HANDON_DEFAULT_TTL_SECONDS",
  );
  const maxTtlSeconds = parseIntInRange(
    env.HANDON_MAX_TTL_SECONDS,
    14400,
    60,
    86400,
    "HANDON_MAX_TTL_SECONDS",
  );
  if (defaultTtlSeconds > maxTtlSeconds) {
    throw new Error("HANDON_DEFAULT_TTL_SECONDS must not exceed HANDON_MAX_TTL_SECONDS");
  }

  const commandTimeoutMs = parseIntInRange(
    env.HANDON_COMMAND_TIMEOUT_MS,
    30000,
    1000,
    60000,
    "HANDON_COMMAND_TIMEOUT_MS",
  );

  return {
    allowedRepos,
    allowedTargets,
    allowedTaskClasses,
    brokerUrl,
    brokerSubmitToken,
    jobKeyHex,
    routesPath,
    pythonBin,
    coordinatorPythonPath,
    capabilitySource,
    defaultTtlSeconds,
    maxTtlSeconds,
    commandTimeoutMs,
    allowInsecureLocalhost,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const githubToken = (env.GITHUB_TOKEN ?? "").trim();
  if (!githubToken) {
    throw new Error("GITHUB_TOKEN is required");
  }

  const allowed = splitCsv(env.ALLOWED_REPOS);
  if (allowed.length === 0) {
    throw new Error("ALLOWED_REPOS must contain at least one explicit owner/repo");
  }
  if (allowed.includes("*")) {
    throw new Error("ALLOWED_REPOS does not support wildcard access");
  }

  const allowedRepos = new Set(allowed.map(normalizeRepository));
  const host = (env.HOST ?? "127.0.0.1").trim();
  const trustedProxy = env.MCP_TRUSTED_PROXY === "true";
  if (!isLoopbackHost(host) && !trustedProxy) {
    throw new Error(
      "refusing non-loopback bind without MCP_TRUSTED_PROXY=true; use Secure MCP Tunnel or an authenticated reverse proxy",
    );
  }

  const port = Number.parseInt(env.PORT ?? "8787", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const routerRepository = normalizeRepository(
    env.ROUTER_REPOSITORY ?? "johnyoonh/github-agent-router",
  );
  const routerWorkflowPath = (
    env.ROUTER_WORKFLOW_PATH ?? ".github/workflows/jules-router.yml"
  ).trim();
  if (!routerWorkflowPath || routerWorkflowPath.startsWith("/")) {
    throw new Error("ROUTER_WORKFLOW_PATH must be a repository-relative path");
  }

  const handOn = loadHandOnConfig(env, allowedRepos);

  return {
    githubToken,
    allowedRepos,
    host,
    port,
    allowedOrigins: new Set(splitCsv(env.MCP_ALLOWED_ORIGINS)),
    trustedProxy,
    routerRepository,
    routerWorkflowPath,
    handOn,
  };
}
