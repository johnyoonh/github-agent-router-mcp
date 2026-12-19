import { createHash } from "node:crypto";
import {
  normalizeRepository,
  type HandOnConfig,
  type HandOnTaskClass,
} from "./config.js";
import type { GitHubComment, GitHubIssue } from "./github.js";
import {
  HandOnCoordinatorError,
  type HandOnBrokerStatus,
  type HandOnCoordinator,
  type HandOnInventoryStatus,
  type HandOnRouteSummary,
  type HandOnTaskSpec,
} from "./handon-coordinator.js";

const SHA40_RE = /^[0-9a-f]{40}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,120}$/;
const HANDON_JOB_ID_RE = /^handon-[0-9a-f]{12}-[0-9a-f]{20}$/;
const ROUTER_MARKER_RE = /<!-- github-agent-router:(\{.*?\}) -->/s;

const JULES_OWNERSHIP_LABELS = new Set([
  "jules:run",
  "jules-owner:a",
  "jules-owner:b",
  "jules:needs-user",
  "jules:changes-required",
]);

const JULES_ACTIVE_STATES = new Set([
  "QUEUED",
  "PLANNING",
  "AWAITING_PLAN_APPROVAL",
  "IN_PROGRESS",
  "PAUSED",
  "AWAITING_USER_FEEDBACK",
]);

const MAX_TRACKED_SUBMISSIONS = 1000;

export interface HandOnGitHubBackend {
  getRepository(repository: string): Promise<{
    default_branch: string;
    archived?: boolean;
    private?: boolean;
  }>;
  getBranchHeadSha(repository: string, branch: string): Promise<string>;
  getIssue(repository: string, number: number): Promise<GitHubIssue>;
  listComments(repository: string, number: number): Promise<GitHubComment[]>;
}

export class HandOnError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "HandOnError";
  }
}

export interface HandOnPlanInput {
  repository: string;
  issue: number;
  target: string;
  taskClass: HandOnTaskClass;
  ttlSeconds?: number;
}

export interface HandOnSubmitInput {
  repository: string;
  issue: number;
  baseSha: string;
  target: string;
  taskClass: HandOnTaskClass;
  idempotencyKey: string;
  expiresAt?: number;
}

export interface HandOnStatusInput {
  repository: string;
  jobId: string;
}

export interface HandOnBlocker {
  code: string;
  message: string;
}

interface TrackedSubmission {
  scopeFingerprint: string;
  expiresAt: number;
  status: "in_flight" | "submitted" | "uncertain" | "conflict";
}

export function computeRepoDigest(normalizedRepo: string): string {
  return createHash("sha256").update(`repo\0${normalizedRepo}`).digest("hex").slice(0, 12);
}

export function deriveHandOnJobId(normalizedRepo: string, idempotencyKey: string): string {
  const repoDigest = computeRepoDigest(normalizedRepo);
  const keyDigest = createHash("sha256")
    .update(`key\0${normalizedRepo}\0${idempotencyKey}`)
    .digest("hex")
    .slice(0, 20);
  return `handon-${repoDigest}-${keyDigest}`;
}

export function isJobIdScopedToRepo(jobId: string, normalizedRepo: string): boolean {
  if (!HANDON_JOB_ID_RE.test(jobId)) {
    return false;
  }
  return jobId.startsWith(`handon-${computeRepoDigest(normalizedRepo)}-`);
}

function labelNames(issue: GitHubIssue): string[] {
  return (issue.labels ?? [])
    .map((label) => (typeof label === "string" ? label : label.name ?? ""))
    .filter(Boolean);
}

function hasJulesLaneOwnership(issue: GitHubIssue, comments: GitHubComment[]): boolean {
  const labels = labelNames(issue);
  for (const label of labels) {
    if (JULES_OWNERSHIP_LABELS.has(label) || label.startsWith("jules-owner:")) {
      return true;
    }
  }
  for (const comment of [...comments].reverse()) {
    const user = comment.user ?? {};
    if (user.login !== "github-actions[bot]" || user.type !== "Bot") {
      continue;
    }
    const match = ROUTER_MARKER_RE.exec(comment.body ?? "");
    if (!match?.[1]) {
      continue;
    }
    try {
      const raw = JSON.parse(match[1]) as Record<string, unknown>;
      if (typeof raw.owner === "string" && raw.owner.length > 0) {
        return true;
      }
      if (typeof raw.state === "string" && JULES_ACTIVE_STATES.has(raw.state)) {
        return true;
      }
    } catch {
      return false;
    }
    break;
  }
  return false;
}

function classifyLifecyclePhase(status: HandOnBrokerStatus): string {
  if (status.state === "queued") {
    return status.expired ? "expired_unclaimed" : "queued";
  }
  if (status.state === "claimed") {
    return "claimed";
  }
  if (status.state === "launch_reported") {
    return "launched";
  }
  if (status.state === "blocked") {
    return "blocked";
  }
  if (status.state === "completed") {
    return "worker_completed";
  }
  if (status.state === "failed") {
    return "worker_failed";
  }
  if (status.state === "ambiguous") {
    return "ambiguous";
  }
  return "unknown";
}

function classifyVerification(status: HandOnBrokerStatus): {
  workerCompleted: boolean;
  gitFleetVerified: false;
  mergedOrPromoted: false;
  status: string;
  note: string;
} {
  const workerCompleted =
    status.state === "completed" && status.completion_outcome === "succeeded";

  let verificationStatus = "not_completed";
  if (workerCompleted) {
    verificationStatus = "pending_git_fleet_verify_pr";
  } else if (status.state === "failed") {
    verificationStatus = "worker_failed";
  } else if (status.state === "blocked") {
    verificationStatus = "blocked_before_launch";
  } else if (status.state === "ambiguous") {
    verificationStatus = "ambiguous_requires_reconciliation";
  }

  return {
    workerCompleted,
    gitFleetVerified: false,
    mergedOrPromoted: false,
    status: verificationStatus,
    note: "Worker completion is not Git Fleet verification, merge, or deployment approval.",
  };
}

export class HandOnFacade {
  private readonly trackedSubmissions = new Map<string, TrackedSubmission>();
  private readonly nowSeconds: () => number;

  constructor(
    private readonly github: HandOnGitHubBackend,
    private readonly coordinator: HandOnCoordinator,
    private readonly config: HandOnConfig,
    nowSeconds?: () => number,
  ) {
    this.nowSeconds = nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  private assertAuthorizedRepo(repository: string): {
    normalizedRepo: string;
    configuredRepo: string;
  } {
    let normalizedRepo: string;
    try {
      normalizedRepo = normalizeRepository(repository);
    } catch {
      throw new HandOnError("invalid_repository", "repository must be a valid owner/repo", 400);
    }
    const configuredRepo = this.config.allowedRepos.get(normalizedRepo);
    if (!configuredRepo) {
      throw new HandOnError(
        "unauthorized_repository",
        `repository is not authorized for HandOn: ${normalizedRepo}`,
        403,
      );
    }
    return { normalizedRepo, configuredRepo };
  }

  private assertAuthorizedScope(input: {
    repository: string;
    issue: number;
    target: string;
    taskClass: HandOnTaskClass;
  }): { normalizedRepo: string; configuredRepo: string } {
    const repo = this.assertAuthorizedRepo(input.repository);
    if (!Number.isSafeInteger(input.issue) || input.issue < 1) {
      throw new HandOnError("invalid_issue", "issue must be a positive integer", 400);
    }
    if (!this.config.allowedTargets.has(input.target)) {
      throw new HandOnError(
        "unauthorized_target",
        `target is not authorized for HandOn: ${input.target}`,
        403,
      );
    }
    if (!this.config.allowedTaskClasses.has(input.taskClass)) {
      throw new HandOnError(
        "unauthorized_task_class",
        `task class is not authorized for HandOn: ${input.taskClass}`,
        403,
      );
    }
    return repo;
  }

  private rememberSubmission(jobId: string, entry: TrackedSubmission): void {
    if (!this.trackedSubmissions.has(jobId) && this.trackedSubmissions.size >= MAX_TRACKED_SUBMISSIONS) {
      const oldestKey = this.trackedSubmissions.keys().next().value;
      if (oldestKey !== undefined) {
        this.trackedSubmissions.delete(oldestKey);
      }
    }
    this.trackedSubmissions.set(jobId, entry);
  }

  async plan(input: HandOnPlanInput): Promise<Record<string, unknown>> {
    const { configuredRepo } = this.assertAuthorizedScope(input);
    const now = this.nowSeconds();

    const ttlSeconds = input.ttlSeconds ?? this.config.defaultTtlSeconds;
    if (
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < 60 ||
      ttlSeconds > this.config.maxTtlSeconds
    ) {
      throw new HandOnError(
        "invalid_ttl",
        `ttlSeconds must be an integer between 60 and ${this.config.maxTtlSeconds}`,
        400,
      );
    }

    const blockers: HandOnBlocker[] = [];
    const repoInfo = await this.github.getRepository(configuredRepo);
    const defaultBranch = repoInfo.default_branch || "main";
    if (repoInfo.archived) {
      blockers.push({ code: "repository_archived", message: "repository is archived" });
    }

    const baseSha = await this.github.getBranchHeadSha(configuredRepo, defaultBranch);
    const issue = await this.github.getIssue(configuredRepo, input.issue);
    if (issue.pull_request !== undefined && issue.pull_request !== null) {
      blockers.push({
        code: "pull_request_not_supported",
        message: "HandOn only accepts GitHub issues, not pull requests",
      });
    }
    if (issue.state !== "open") {
      blockers.push({ code: "issue_not_open", message: "target issue is not open" });
    }

    const comments = await this.github.listComments(configuredRepo, input.issue);
    if (hasJulesLaneOwnership(issue, comments)) {
      blockers.push({
        code: "jules_lane_conflict",
        message: "issue is already signaled or owned by the Jules lane",
      });
    }

    let inventoryStatus: HandOnInventoryStatus;
    try {
      inventoryStatus = await this.coordinator.checkInventory(input.target, now);
      if (!inventoryStatus.runtimeReady) {
        blockers.push({
          code: "runtime_not_ready",
          message: inventoryStatus.reason ?? "target Orca runtime is not ready",
        });
      }
    } catch (error) {
      if (error instanceof HandOnCoordinatorError) {
        blockers.push({ code: error.code, message: error.message });
        inventoryStatus = {
          source: this.config.capabilitySource.mode,
          fresh: false,
          ageSeconds: 0,
          runtimeReady: false,
          reason: error.message,
        };
      } else {
        throw error;
      }
    }

    const proposedExpiresAt = now + ttlSeconds;
    let eligibleRoute: HandOnRouteSummary | null = null;

    if (inventoryStatus.fresh && inventoryStatus.runtimeReady) {
      const planTask: HandOnTaskSpec = {
        repository: configuredRepo,
        issue: input.issue,
        base_sha: baseSha,
        task_class: input.taskClass,
        target: input.target,
        expires_at: proposedExpiresAt,
        job_id: "plan-preview",
      };
      try {
        eligibleRoute = await this.coordinator.selectRoute(planTask, now);
      } catch (error) {
        if (error instanceof HandOnCoordinatorError) {
          blockers.push({ code: error.code, message: error.message });
        } else {
          throw error;
        }
      }
    }

    return {
      ready: blockers.length === 0 && eligibleRoute !== null,
      repository: configuredRepo,
      issue: input.issue,
      issueUrl: issue.html_url,
      defaultBranch,
      baseSha,
      target: input.target,
      taskClass: input.taskClass,
      proposedExpiresAt,
      eligibleRoute,
      inventoryStatus,
      blockers,
    };
  }

  async submit(input: HandOnSubmitInput): Promise<{ jobId: string; state: string }> {
    const { normalizedRepo, configuredRepo } = this.assertAuthorizedScope(input);
    const now = this.nowSeconds();

    if (typeof input.baseSha !== "string" || !SHA40_RE.test(input.baseSha)) {
      throw new HandOnError(
        "invalid_base_sha",
        "baseSha must be a 40-character lowercase hexadecimal commit SHA",
        400,
      );
    }
    if (typeof input.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw new HandOnError(
        "invalid_idempotency_key",
        "idempotencyKey must be 8-120 characters from [A-Za-z0-9_.:-]",
        400,
      );
    }
    if (
      input.expiresAt !== undefined &&
      (!Number.isSafeInteger(input.expiresAt) ||
        input.expiresAt <= now ||
        input.expiresAt > now + this.config.maxTtlSeconds)
    ) {
      throw new HandOnError(
        "invalid_expires_at",
        `expiresAt must be an integer Unix timestamp between ${now + 1} and ${now + this.config.maxTtlSeconds}`,
        400,
      );
    }

    const jobId = deriveHandOnJobId(normalizedRepo, input.idempotencyKey);
    const scopeFingerprint = JSON.stringify({
      repository: configuredRepo,
      issue: input.issue,
      baseSha: input.baseSha,
      target: input.target,
      taskClass: input.taskClass,
    });

    const existing = this.trackedSubmissions.get(jobId);
    if (existing) {
      if (existing.status === "conflict" || existing.scopeFingerprint !== scopeFingerprint) {
        throw new HandOnError(
          "idempotency_conflict",
          "idempotencyKey conflicts with an existing job; inspect with handon_status and use a new idempotencyKey for a different scope",
          409,
        );
      }
      try {
        const reconciled = await this.coordinator.getStatus(jobId);
        this.rememberSubmission(jobId, {
          ...existing,
          status: "submitted",
        });
        return { jobId: reconciled.id, state: reconciled.state };
      } catch (error) {
        if (error instanceof HandOnCoordinatorError && error.code === "broker_not_found") {
          if (existing.expiresAt <= now) {
            throw new HandOnError(
              "submission_expired",
              "previous unconfirmed submission window expired; re-run handon_plan with a new idempotencyKey",
              409,
            );
          }
          // Confirmed absent on broker; fall through to re-verify live preconditions and submit with preserved expiresAt.
        } else {
          throw new HandOnError(
            "reconciliation_required",
            `unable to reconcile existing job ${jobId}; inspect handon_status instead of blindly resubmitting`,
            503,
          );
        }
      }
    }

    const repoInfo = await this.github.getRepository(configuredRepo);
    if (repoInfo.archived) {
      throw new HandOnError("repository_archived", "cannot submit job for archived repository", 409);
    }
    const defaultBranch = repoInfo.default_branch || "main";
    const currentHeadSha = await this.github.getBranchHeadSha(configuredRepo, defaultBranch);
    if (currentHeadSha !== input.baseSha) {
      throw new HandOnError(
        "stale_base_sha",
        "baseSha does not match the current default branch head; re-run handon_plan",
        409,
      );
    }

    const issue = await this.github.getIssue(configuredRepo, input.issue);
    if (issue.pull_request !== undefined && issue.pull_request !== null) {
      throw new HandOnError(
        "pull_request_not_supported",
        "HandOn only accepts GitHub issues, not pull requests",
        400,
      );
    }
    if (issue.state !== "open") {
      throw new HandOnError("issue_not_open", "cannot submit job for closed issue", 409);
    }

    const comments = await this.github.listComments(configuredRepo, input.issue);
    if (hasJulesLaneOwnership(issue, comments)) {
      throw new HandOnError(
        "jules_lane_conflict",
        "cannot submit HandOn job while the issue is signaled or owned by the Jules lane",
        409,
      );
    }

    const inventory = await this.coordinator.checkInventory(input.target, now);
    if (!inventory.fresh || !inventory.runtimeReady) {
      throw new HandOnError(
        "runtime_not_ready",
        inventory.reason ?? "target capability inventory is not ready",
        503,
      );
    }

    const expiresAt = input.expiresAt ?? existing?.expiresAt ?? now + this.config.defaultTtlSeconds;
    if (expiresAt <= now || expiresAt > now + this.config.maxTtlSeconds) {
      throw new HandOnError(
        "invalid_expires_at",
        "job expiration timestamp is outside the permitted window",
        400,
      );
    }

    const task: HandOnTaskSpec = {
      repository: configuredRepo,
      issue: input.issue,
      base_sha: input.baseSha,
      task_class: input.taskClass,
      target: input.target,
      expires_at: expiresAt,
      job_id: jobId,
    };

    this.rememberSubmission(jobId, {
      scopeFingerprint,
      expiresAt,
      status: "in_flight",
    });

    try {
      const submitted = await this.coordinator.signAndSubmit(task, now);
      this.rememberSubmission(jobId, {
        scopeFingerprint,
        expiresAt,
        status: "submitted",
      });
      return {
        jobId: submitted.job_id,
        state: submitted.state,
      };
    } catch (error) {
      if (error instanceof HandOnCoordinatorError) {
        if (error.code === "broker_conflict") {
          this.rememberSubmission(jobId, {
            scopeFingerprint,
            expiresAt,
            status: "conflict",
          });
          throw new HandOnError(
            "job_conflict",
            `broker rejected job ${jobId} due to a conflicting payload; inspect with handon_status`,
            409,
          );
        }
        if (error.code === "broker_unavailable") {
          this.rememberSubmission(jobId, {
            scopeFingerprint,
            expiresAt,
            status: "uncertain",
          });
          try {
            const reconciled = await this.coordinator.getStatus(jobId);
            this.rememberSubmission(jobId, {
              scopeFingerprint,
              expiresAt,
              status: "submitted",
            });
            return {
              jobId: reconciled.id,
              state: reconciled.state,
            };
          } catch {
            throw new HandOnError(
              "submission_uncertain",
              `broker submission outcome is uncertain for ${jobId}; reconcile with handon_status instead of blindly resubmitting`,
              503,
            );
          }
        }
        // Pre-submit rejection (no eligible route, unauthorized token, invalid input) never committed a job.
        if (!existing) {
          this.trackedSubmissions.delete(jobId);
        }
        throw new HandOnError(error.code, error.message, error.status);
      }
      if (!existing) {
        this.trackedSubmissions.delete(jobId);
      }
      throw error;
    }
  }

  async status(input: HandOnStatusInput): Promise<Record<string, unknown>> {
    const { normalizedRepo, configuredRepo } = this.assertAuthorizedRepo(input.repository);
    if (typeof input.jobId !== "string" || !isJobIdScopedToRepo(input.jobId, normalizedRepo)) {
      throw new HandOnError(
        "job_scope_mismatch",
        "jobId is invalid or does not belong to the requested repository",
        403,
      );
    }

    let raw: HandOnBrokerStatus;
    try {
      raw = await this.coordinator.getStatus(input.jobId);
    } catch (error) {
      if (error instanceof HandOnCoordinatorError) {
        throw new HandOnError(error.code, error.message, error.status);
      }
      throw error;
    }

    return {
      repository: configuredRepo,
      jobId: raw.id,
      state: raw.state,
      expired: raw.expired,
      lifecyclePhase: classifyLifecyclePhase(raw),
      completionOutcome: raw.completion_outcome,
      receiptSha256: raw.receipt_sha256,
      dispatchId: raw.dispatch_id,
      taskId: raw.task_id,
      runId: raw.run_id,
      timestamps: {
        expiresAt: raw.expires_at,
        claimedAt: raw.claimed_at,
        reportedAt: raw.reported_at,
        completedAt: raw.completed_at,
      },
      verification: classifyVerification(raw),
    };
  }
}
