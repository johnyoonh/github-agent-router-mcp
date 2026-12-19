import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HandOnConfig, HandOnTaskClass } from "./config.js";

const execFileAsync = promisify(execFileCallback);

const SAFE_ID_RE = /^[A-Za-z0-9_.:/-]{1,160}$/;
const DISPATCH_ID_RE = /^(?:dispatch|ctx)_[A-Za-z0-9_-]{1,120}$/;
const TASK_ID_RE = /^task_[A-Za-z0-9_-]{1,120}$/;
const RUN_ID_RE = /^run_[A-Za-z0-9_-]{1,120}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_INVENTORY_BYTES = 1024 * 1024;
const MAX_CLOCK_SKEW_SECONDS = 60;

const SAFE_PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "LANG",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "ORCA_USER_DATA_PATH",
  "ORCA_ENVIRONMENT",
  "ORCA_AGENT_SESSION_ID",
  "ORCA_TERMINAL_HANDLE",
  "ORCA_STRUCTURED_SESSION",
] as const;

export interface HandOnTaskSpec {
  repository: string;
  issue: number;
  base_sha: string;
  task_class: HandOnTaskClass;
  target: string;
  expires_at: number;
  job_id: string;
}

export interface HandOnRouteSummary {
  id: string;
  agent: string;
  model: string;
  effort: string;
}

export interface HandOnInventoryStatus {
  source: "inventory_file" | "local_orca";
  fresh: boolean;
  ageSeconds: number;
  runtimeReady: boolean;
  reason?: string;
}

export interface HandOnSubmitResult {
  job_id: string;
  state: string;
}

export interface HandOnBrokerStatus {
  id: string;
  state: string;
  expires_at: number;
  claimed_at: number | null;
  reported_at: number | null;
  completed_at: number | null;
  run_id: string | null;
  task_id: string | null;
  dispatch_id: string | null;
  completion_outcome: string | null;
  receipt_sha256: string | null;
  expired: boolean;
}

export type HandOnCoordinatorErrorCode =
  | "inventory_missing"
  | "inventory_stale"
  | "inventory_invalid"
  | "inventory_target_mismatch"
  | "runtime_not_ready"
  | "no_eligible_route"
  | "broker_unauthorized"
  | "broker_forbidden"
  | "broker_conflict"
  | "broker_not_found"
  | "broker_unavailable"
  | "broker_invalid"
  | "coordinator_error";

export class HandOnCoordinatorError extends Error {
  constructor(
    public readonly code: HandOnCoordinatorErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "HandOnCoordinatorError";
  }
}

export interface HandOnCoordinator {
  checkInventory(target: string, nowSeconds?: number): Promise<HandOnInventoryStatus>;
  selectRoute(task: HandOnTaskSpec, nowSeconds?: number): Promise<HandOnRouteSummary>;
  signAndSubmit(task: HandOnTaskSpec, nowSeconds?: number): Promise<HandOnSubmitResult>;
  getStatus(jobId: string): Promise<HandOnBrokerStatus>;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
    encoding: "utf8";
  },
) => Promise<{ stdout: string; stderr: string }>;

interface ValidatedInventoryDocument {
  status: HandOnInventoryStatus;
  canonicalInventory: {
    runtime_ready: boolean;
    runtime_state: string | null;
    app_version: string | null;
    installed_agents: string[];
    catalogs: Record<string, unknown>;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeString(value: unknown, pattern: RegExp = SAFE_ID_RE): value is string {
  return typeof value === "string" && pattern.test(value);
}

function parseOptionalInt(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  throw new HandOnCoordinatorError("broker_invalid", "broker returned invalid timestamp field");
}

function parseOptionalString(value: unknown, pattern: RegExp): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" && pattern.test(value)) {
    return value;
  }
  throw new HandOnCoordinatorError("broker_invalid", "broker returned invalid identifier field");
}

function buildFilteredEnv(
  config: HandOnConfig,
  extra: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of SAFE_PASSTHROUGH_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) {
      filtered[key] = value;
    }
  }
  filtered.PYTHONPATH = config.coordinatorPythonPath;
  for (const [key, value] of Object.entries(extra)) {
    filtered[key] = value;
  }
  return filtered;
}

function classifyCoordinatorError(stderr: string, timedOut: boolean): HandOnCoordinatorError {
  if (timedOut) {
    return new HandOnCoordinatorError(
      "broker_unavailable",
      "coordinator request timed out; reconcile status before retrying",
      504,
    );
  }
  const text = stderr.toLowerCase();
  if (text.includes("no eligible approved route")) {
    return new HandOnCoordinatorError(
      "no_eligible_route",
      "no eligible approved non-paid route for target and task class",
      422,
    );
  }
  if (text.includes("http 401")) {
    return new HandOnCoordinatorError(
      "broker_unauthorized",
      "broker rejected submitter authentication",
      401,
    );
  }
  if (text.includes("http 403")) {
    return new HandOnCoordinatorError(
      "broker_forbidden",
      "broker denied authorization for this request",
      403,
    );
  }
  if (text.includes("http 404")) {
    return new HandOnCoordinatorError("broker_not_found", "job not found in broker", 404);
  }
  if (text.includes("http 409")) {
    return new HandOnCoordinatorError(
      "broker_conflict",
      "broker rejected job due to an identity or state conflict",
      409,
    );
  }
  if (text.includes("http 400")) {
    return new HandOnCoordinatorError(
      "broker_invalid",
      "broker rejected request payload as invalid",
      400,
    );
  }
  if (
    text.includes("http 503") ||
    text.includes("http 502") ||
    text.includes("http 504") ||
    text.includes("broker transport error")
  ) {
    return new HandOnCoordinatorError(
      "broker_unavailable",
      "broker is unavailable or returned an uncertain state; reconcile before retrying",
      503,
    );
  }
  if (text.includes("broker redirect rejected")) {
    return new HandOnCoordinatorError(
      "broker_invalid",
      "broker returned a disallowed redirect",
      502,
    );
  }
  if (text.includes("orca cli returned") || text.includes("orca failed to list")) {
    return new HandOnCoordinatorError(
      "runtime_not_ready",
      "local Orca runtime probe failed",
      503,
    );
  }
  if (text.includes("invalid route configuration") || text.includes("duplicate route ids")) {
    return new HandOnCoordinatorError(
      "coordinator_error",
      "operator route configuration is invalid",
      500,
    );
  }
  if (text.includes("task scope denied") || text.includes("unsupported task class")) {
    return new HandOnCoordinatorError(
      "broker_invalid",
      "coordinator rejected task scope",
      400,
    );
  }
  if (text.includes("invalid expiry")) {
    return new HandOnCoordinatorError(
      "broker_invalid",
      "job expiration timestamp is invalid or out of bounds",
      400,
    );
  }
  return new HandOnCoordinatorError(
    "coordinator_error",
    "coordinator command failed",
    500,
  );
}

export class SubprocessHandOnCoordinator implements HandOnCoordinator {
  private readonly execFileFn: ExecFileLike;

  constructor(
    private readonly config: HandOnConfig,
    execFileFn?: ExecFileLike,
  ) {
    this.execFileFn =
      execFileFn ??
      (async (file, args, options) => {
        const result = await execFileAsync(file, [...args], {
          ...options,
          windowsHide: true,
        });
        return {
          stdout: String(result.stdout ?? ""),
          stderr: String(result.stderr ?? ""),
        };
      });
  }

  private async runCoordinator(
    args: string[],
    extraEnv: Record<string, string>,
  ): Promise<unknown> {
    const env = buildFilteredEnv(this.config, extraEnv);
    try {
      const { stdout } = await this.execFileFn(
        this.config.pythonBin,
        ["-m", "github_agent_router.orca_jobs", ...args],
        {
          env,
          timeout: this.config.commandTimeoutMs,
          maxBuffer: 512 * 1024,
          encoding: "utf8",
        },
      );
      const trimmed = stdout.trim();
      if (!trimmed) {
        return {};
      }
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        throw new HandOnCoordinatorError(
          "coordinator_error",
          "coordinator returned invalid JSON output",
          500,
        );
      }
    } catch (error) {
      if (error instanceof HandOnCoordinatorError) {
        throw error;
      }
      const err = error as { stderr?: unknown; killed?: boolean; signal?: string; code?: string };
      const timedOut =
        err?.code === "ETIMEDOUT" || (err?.killed === true && err?.signal === "SIGTERM");
      const stderr = typeof err?.stderr === "string" ? err.stderr : "";
      throw classifyCoordinatorError(stderr, timedOut);
    }
  }

  private async loadValidatedInventoryFile(
    target: string,
    nowSeconds: number,
  ): Promise<ValidatedInventoryDocument> {
    if (this.config.capabilitySource.mode !== "inventory_file") {
      throw new HandOnCoordinatorError(
        "coordinator_error",
        "inventory file mode is not configured",
        500,
      );
    }
    const { inventoryPath, maxAgeSeconds } = this.config.capabilitySource;
    let fileStats;
    try {
      fileStats = await stat(inventoryPath);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "ENOENT") {
        throw new HandOnCoordinatorError(
          "inventory_missing",
          "target capability inventory is missing",
          503,
        );
      }
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory is unreadable",
        503,
      );
    }
    if (!fileStats.isFile() || fileStats.size > MAX_INVENTORY_BYTES) {
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory is invalid",
        503,
      );
    }

    const mtimeSeconds = Math.floor(fileStats.mtimeMs / 1000);
    const mtimeAge = nowSeconds - mtimeSeconds;
    if (mtimeAge < -MAX_CLOCK_SKEW_SECONDS || mtimeAge > maxAgeSeconds) {
      throw new HandOnCoordinatorError(
        "inventory_stale",
        "target capability inventory is stale",
        503,
      );
    }

    let parsed: unknown;
    try {
      const raw = await readFile(inventoryPath, "utf8");
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory contains invalid JSON",
        503,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory has unexpected shape",
        503,
      );
    }

    let entry: Record<string, unknown>;
    let topLevelProbedAt: unknown;
    if (Object.hasOwn(parsed, "targets")) {
      if (!isPlainObject(parsed.targets)) {
        throw new HandOnCoordinatorError(
          "inventory_invalid",
          "target capability inventory targets map is invalid",
          503,
        );
      }
      const targetEntry = Object.hasOwn(parsed.targets, target)
        ? parsed.targets[target]
        : undefined;
      if (!isPlainObject(targetEntry)) {
        throw new HandOnCoordinatorError(
          "inventory_target_mismatch",
          "no capability inventory entry exists for target",
          503,
        );
      }
      entry = targetEntry;
      topLevelProbedAt = parsed.probed_at;
    } else {
      if (parsed.target !== undefined) {
        if (typeof parsed.target !== "string" || parsed.target !== target) {
          throw new HandOnCoordinatorError(
            "inventory_target_mismatch",
            "capability inventory does not match requested target",
            503,
          );
        }
      } else if (this.config.allowedTargets.size > 1) {
        throw new HandOnCoordinatorError(
          "inventory_target_mismatch",
          "capability inventory must be target-scoped when multiple targets are allowed",
          503,
        );
      }
      entry = parsed;
    }

    const probedAtRaw = entry.probed_at !== undefined ? entry.probed_at : topLevelProbedAt;
    let effectiveAge = Math.max(0, mtimeAge);
    if (probedAtRaw !== undefined) {
      if (typeof probedAtRaw !== "number" || !Number.isSafeInteger(probedAtRaw) || probedAtRaw <= 0) {
        throw new HandOnCoordinatorError(
          "inventory_invalid",
          "target capability inventory has invalid probed_at timestamp",
          503,
        );
      }
      const probedAge = nowSeconds - probedAtRaw;
      if (probedAge < -MAX_CLOCK_SKEW_SECONDS || probedAge > maxAgeSeconds) {
        throw new HandOnCoordinatorError(
          "inventory_stale",
          "target capability inventory timestamp is stale",
          503,
        );
      }
      effectiveAge = Math.max(effectiveAge, Math.max(0, probedAge));
    }

    if (typeof entry.runtime_ready !== "boolean") {
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory is missing runtime_ready flag",
        503,
      );
    }

    const installedAgentsRaw = entry.installed_agents ?? [];
    if (
      !Array.isArray(installedAgentsRaw) ||
      !installedAgentsRaw.every((item) => isSafeString(item))
    ) {
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory has invalid installed_agents",
        503,
      );
    }

    const catalogsRaw = entry.catalogs ?? {};
    if (!isPlainObject(catalogsRaw)) {
      throw new HandOnCoordinatorError(
        "inventory_invalid",
        "target capability inventory has invalid catalogs",
        503,
      );
    }

    const runtimeReady = entry.runtime_ready;
    return {
      status: {
        source: "inventory_file",
        fresh: true,
        ageSeconds: effectiveAge,
        runtimeReady,
        ...(runtimeReady ? {} : { reason: "target Orca runtime is not ready" }),
      },
      canonicalInventory: {
        runtime_ready: runtimeReady,
        runtime_state: typeof entry.runtime_state === "string" ? entry.runtime_state : null,
        app_version: typeof entry.app_version === "string" ? entry.app_version : null,
        installed_agents: installedAgentsRaw,
        catalogs: catalogsRaw,
      },
    };
  }

  private async withTempWorkspace<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "handon-coord-"));
    try {
      await chmod(dir, 0o700);
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private allowedReposCsv(): string {
    return [...this.config.allowedRepos.values()].join(",");
  }

  async checkInventory(
    target: string,
    nowSeconds: number = Math.floor(Date.now() / 1000),
  ): Promise<HandOnInventoryStatus> {
    if (this.config.capabilitySource.mode === "inventory_file") {
      const validated = await this.loadValidatedInventoryFile(target, nowSeconds);
      return validated.status;
    }

    const parsed = await this.runCoordinator(
      ["probe", "--orca", this.config.capabilitySource.orcaPath],
      {},
    );
    if (!isPlainObject(parsed) || typeof parsed.runtime_ready !== "boolean") {
      throw new HandOnCoordinatorError(
        "runtime_not_ready",
        "local Orca runtime probe returned unexpected shape",
        503,
      );
    }
    const runtimeReady = parsed.runtime_ready;
    return {
      source: "local_orca",
      fresh: true,
      ageSeconds: 0,
      runtimeReady,
      ...(runtimeReady ? {} : { reason: "target Orca runtime is not ready" }),
    };
  }

  async selectRoute(
    task: HandOnTaskSpec,
    nowSeconds: number = Math.floor(Date.now() / 1000),
  ): Promise<HandOnRouteSummary> {
    let validatedInventory: ValidatedInventoryDocument | null = null;
    if (this.config.capabilitySource.mode === "inventory_file") {
      validatedInventory = await this.loadValidatedInventoryFile(task.target, nowSeconds);
      if (!validatedInventory.status.runtimeReady) {
        throw new HandOnCoordinatorError(
          "runtime_not_ready",
          "target Orca runtime is not ready",
          503,
        );
      }
    }

    return this.withTempWorkspace(async (dir) => {
      const taskPath = join(dir, "task.json");
      await writeFile(taskPath, JSON.stringify(task), { mode: 0o600 });

      const args = [
        "select",
        "--task",
        taskPath,
        "--routes",
        this.config.routesPath,
        "--allowed-repos",
        this.allowedReposCsv(),
      ];

      if (validatedInventory) {
        const inventoryPath = join(dir, "inventory.json");
        await writeFile(inventoryPath, JSON.stringify(validatedInventory.canonicalInventory), {
          mode: 0o600,
        });
        args.push("--inventory", inventoryPath);
      } else if (this.config.capabilitySource.mode === "local_orca") {
        args.push("--orca", this.config.capabilitySource.orcaPath);
      }

      const parsed = await this.runCoordinator(args, {});
      if (
        !isPlainObject(parsed) ||
        !isSafeString(parsed.id) ||
        !isSafeString(parsed.agent) ||
        !isSafeString(parsed.model) ||
        !isSafeString(parsed.effort)
      ) {
        throw new HandOnCoordinatorError(
          "coordinator_error",
          "coordinator returned invalid route selection",
          500,
        );
      }
      return {
        id: parsed.id,
        agent: parsed.agent,
        model: parsed.model,
        effort: parsed.effort,
      };
    });
  }

  async signAndSubmit(
    task: HandOnTaskSpec,
    nowSeconds: number = Math.floor(Date.now() / 1000),
  ): Promise<HandOnSubmitResult> {
    let validatedInventory: ValidatedInventoryDocument | null = null;
    if (this.config.capabilitySource.mode === "inventory_file") {
      validatedInventory = await this.loadValidatedInventoryFile(task.target, nowSeconds);
      if (!validatedInventory.status.runtimeReady) {
        throw new HandOnCoordinatorError(
          "runtime_not_ready",
          "target Orca runtime is not ready",
          503,
        );
      }
    }

    return this.withTempWorkspace(async (dir) => {
      const taskPath = join(dir, "task.json");
      const envelopePath = join(dir, "envelope.json");
      await writeFile(taskPath, JSON.stringify(task), { mode: 0o600 });

      const signArgs = [
        "sign",
        "--task",
        taskPath,
        "--routes",
        this.config.routesPath,
        "--allowed-repos",
        this.allowedReposCsv(),
        "--output",
        envelopePath,
      ];

      if (validatedInventory) {
        const inventoryPath = join(dir, "inventory.json");
        await writeFile(inventoryPath, JSON.stringify(validatedInventory.canonicalInventory), {
          mode: 0o600,
        });
        signArgs.push("--inventory", inventoryPath);
      } else if (this.config.capabilitySource.mode === "local_orca") {
        signArgs.push("--orca", this.config.capabilitySource.orcaPath);
      }

      await this.runCoordinator(signArgs, {
        ORCA_JOB_KEY_HEX: this.config.jobKeyHex,
      });

      const submitArgs = [
        "submit",
        "--broker-url",
        this.config.brokerUrl,
        "--envelope",
        envelopePath,
        "--timeout",
        String(Math.max(1, Math.floor(this.config.commandTimeoutMs / 1000))),
      ];
      if (this.config.allowInsecureLocalhost) {
        submitArgs.push("--allow-insecure-localhost");
      }

      const parsed = await this.runCoordinator(submitArgs, {
        BROKER_SUBMIT_TOKEN: this.config.brokerSubmitToken,
      });
      if (
        !isPlainObject(parsed) ||
        !isSafeString(parsed.job_id) ||
        !isSafeString(parsed.state)
      ) {
        throw new HandOnCoordinatorError(
          "broker_invalid",
          "broker returned unexpected submission response",
          502,
        );
      }
      return {
        job_id: parsed.job_id,
        state: parsed.state,
      };
    });
  }

  async getStatus(jobId: string): Promise<HandOnBrokerStatus> {
    if (!isSafeString(jobId)) {
      throw new HandOnCoordinatorError("broker_invalid", "invalid jobId format", 400);
    }
    const args = [
      "status",
      "--broker-url",
      this.config.brokerUrl,
      "--job-id",
      jobId,
      "--timeout",
      String(Math.max(1, Math.floor(this.config.commandTimeoutMs / 1000))),
    ];
    if (this.config.allowInsecureLocalhost) {
      args.push("--allow-insecure-localhost");
    }

    const parsed = await this.runCoordinator(args, {
      BROKER_SUBMIT_TOKEN: this.config.brokerSubmitToken,
    });
    if (
      !isPlainObject(parsed) ||
      !isSafeString(parsed.id) ||
      !isSafeString(parsed.state) ||
      typeof parsed.expires_at !== "number" ||
      !Number.isSafeInteger(parsed.expires_at) ||
      typeof parsed.expired !== "boolean"
    ) {
      throw new HandOnCoordinatorError(
        "broker_invalid",
        "broker returned unexpected status response",
        502,
      );
    }

    return {
      id: parsed.id,
      state: parsed.state,
      expires_at: parsed.expires_at,
      claimed_at: parseOptionalInt(parsed.claimed_at),
      reported_at: parseOptionalInt(parsed.reported_at),
      completed_at: parseOptionalInt(parsed.completed_at),
      run_id: parseOptionalString(parsed.run_id, RUN_ID_RE),
      task_id: parseOptionalString(parsed.task_id, TASK_ID_RE),
      dispatch_id: parseOptionalString(parsed.dispatch_id, DISPATCH_ID_RE),
      completion_outcome: parseOptionalString(parsed.completion_outcome, SAFE_ID_RE),
      receipt_sha256: parseOptionalString(parsed.receipt_sha256, SHA256_RE),
      expired: parsed.expired,
    };
  }
}
