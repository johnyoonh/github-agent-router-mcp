import assert from "node:assert/strict";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { HandOnConfig } from "../src/config.js";
import type { GitHubComment, GitHubIssue, HarnessInfo } from "../src/github.js";
import {
  HandOnError,
  HandOnFacade,
  deriveHandOnJobId,
  type HandOnGitHubBackend,
} from "../src/handon.js";
import {
  HandOnCoordinatorError,
  SubprocessHandOnCoordinator,
  type ExecFileLike,
  type HandOnBrokerStatus,
  type HandOnCoordinator,
  type HandOnInventoryStatus,
  type HandOnRouteSummary,
  type HandOnSubmitResult,
  type HandOnTaskSpec,
} from "../src/handon-coordinator.js";
import { createMcpServer } from "../src/mcp.js";
import { RouterFacade, type RouterBackend } from "../src/router.js";

const BASE_SHA = "1".repeat(40);
const MOVED_SHA = "2".repeat(40);
const RECEIPT_SHA = "a".repeat(64);
const NOW = 1_766_100_000;

function makeHandOnConfig(overrides: Partial<HandOnConfig> = {}): HandOnConfig {
  return {
    allowedRepos: new Map([
      ["owner/repo", "owner/repo"],
      ["owner/other", "owner/other"],
    ]),
    allowedTargets: new Set(["workstation-a"]),
    allowedTaskClasses: new Set(["audit", "docs", "implementation"]),
    brokerUrl: "https://broker.example",
    brokerSubmitToken: "submit-token-0123456789abcdefghijklmnopqrstuvwxyz",
    jobKeyHex: "cd".repeat(32),
    routesPath: "/etc/handon/routes.json",
    pythonBin: "/usr/bin/python3",
    coordinatorPythonPath: "/opt/router/src",
    capabilitySource: {
      mode: "inventory_file",
      inventoryPath: "/var/lib/handon/inventory.json",
      maxAgeSeconds: 900,
    },
    defaultTtlSeconds: 3600,
    maxTtlSeconds: 14400,
    commandTimeoutMs: 30000,
    allowInsecureLocalhost: false,
    ...overrides,
  };
}

class FakeGitHub implements HandOnGitHubBackend, RouterBackend {
  archived = false;
  defaultBranch = "main";
  headSha = BASE_SHA;
  inspectHarnessCalls = 0;
  harness: HarnessInfo = {
    ready: false,
    mode: "missing",
    defaultBranch: "main",
    reason: "missing .github/workflows/jules-router.yml on main",
  };
  issue: GitHubIssue = {
    number: 42,
    title: "Audit repo",
    body: "Please run a read-only audit.",
    state: "open",
    html_url: "https://github.com/owner/repo/issues/42",
    labels: [],
  };
  comments: GitHubComment[] = [];

  async inspectHarness(): Promise<HarnessInfo> {
    this.inspectHarnessCalls += 1;
    return this.harness;
  }

  async getRepository(): Promise<{
    default_branch: string;
    archived?: boolean;
    private?: boolean;
  }> {
    return {
      default_branch: this.defaultBranch,
      archived: this.archived,
      private: true,
    };
  }

  async getBranchHeadSha(): Promise<string> {
    return this.headSha;
  }

  async getIssue(): Promise<GitHubIssue> {
    return this.issue;
  }

  async createIssue(_repository: string, title: string, body: string): Promise<GitHubIssue> {
    this.issue = { ...this.issue, title, body };
    return this.issue;
  }

  async addLabels(): Promise<void> {}

  async addComment(_repository: string, _number: number, body: string): Promise<GitHubComment> {
    return { id: 1, body, html_url: "https://github.com/owner/repo/issues/42#issuecomment-1" };
  }

  async listComments(): Promise<GitHubComment[]> {
    return this.comments;
  }
}

class FakeCoordinator implements HandOnCoordinator {
  inventoryStatus: HandOnInventoryStatus = {
    source: "inventory_file",
    fresh: true,
    ageSeconds: 15,
    runtimeReady: true,
  };
  inventoryError: HandOnCoordinatorError | null = null;
  route: HandOnRouteSummary = {
    id: "route-free-audit",
    agent: "codex",
    model: "gpt-5.3-codex",
    effort: "low",
  };
  selectError: HandOnCoordinatorError | null = null;
  submitError: HandOnCoordinatorError | null = null;
  statusError: HandOnCoordinatorError | null = null;
  jobs = new Map<string, HandOnBrokerStatus>();
  submittedTasks: HandOnTaskSpec[] = [];
  selectCalls = 0;
  submitCalls = 0;
  statusCalls = 0;

  async checkInventory(): Promise<HandOnInventoryStatus> {
    if (this.inventoryError) {
      throw this.inventoryError;
    }
    return this.inventoryStatus;
  }

  async selectRoute(): Promise<HandOnRouteSummary> {
    this.selectCalls += 1;
    if (this.selectError) {
      throw this.selectError;
    }
    return this.route;
  }

  async signAndSubmit(task: HandOnTaskSpec): Promise<HandOnSubmitResult> {
    this.submitCalls += 1;
    this.submittedTasks.push(task);
    if (this.submitError) {
      throw this.submitError;
    }
    const existing = this.jobs.get(task.job_id);
    if (existing) {
      return { job_id: existing.id, state: existing.state };
    }
    this.jobs.set(task.job_id, {
      id: task.job_id,
      state: "queued",
      expires_at: task.expires_at,
      claimed_at: null,
      reported_at: null,
      completed_at: null,
      run_id: null,
      task_id: null,
      dispatch_id: null,
      completion_outcome: null,
      receipt_sha256: null,
      expired: false,
    });
    return { job_id: task.job_id, state: "queued" };
  }

  async getStatus(jobId: string): Promise<HandOnBrokerStatus> {
    this.statusCalls += 1;
    if (this.statusError) {
      throw this.statusError;
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new HandOnCoordinatorError("broker_not_found", "job not found in broker", 404);
    }
    return job;
  }
}

test("handon_plan works without a Jules Actions harness and previews route without launching", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  const plan = await facade.plan({
    repository: "owner/repo",
    issue: 42,
    target: "workstation-a",
    taskClass: "audit",
  });

  assert.equal(plan.ready, true);
  assert.equal(plan.baseSha, BASE_SHA);
  assert.equal(plan.proposedExpiresAt, NOW + 3600);
  assert.deepEqual(plan.eligibleRoute, coordinator.route);
  assert.deepEqual(plan.blockers, []);
  assert.equal(github.inspectHarnessCalls, 0);
  assert.equal(coordinator.submitCalls, 0);
});

test("handon_plan reports blockers for closed issue, PR, archived repo, Jules conflict, stale inventory, and paid-only routes", async () => {
  // Closed issue
  {
    const github = new FakeGitHub();
    github.issue = { ...github.issue, state: "closed" };
    const coordinator = new FakeCoordinator();
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.ok((plan.blockers as Array<{ code: string }>).some((b) => b.code === "issue_not_open"));
  }

  // Pull request
  {
    const github = new FakeGitHub();
    github.issue = { ...github.issue, pull_request: { url: "https://api.github.com/pulls/42" } };
    const coordinator = new FakeCoordinator();
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.ok(
      (plan.blockers as Array<{ code: string }>).some(
        (b) => b.code === "pull_request_not_supported",
      ),
    );
  }

  // Archived repo
  {
    const github = new FakeGitHub();
    github.archived = true;
    const coordinator = new FakeCoordinator();
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.ok(
      (plan.blockers as Array<{ code: string }>).some((b) => b.code === "repository_archived"),
    );
  }

  // Jules label conflict
  {
    const github = new FakeGitHub();
    github.issue = { ...github.issue, labels: ["jules:run"] };
    const coordinator = new FakeCoordinator();
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.ok(
      (plan.blockers as Array<{ code: string }>).some((b) => b.code === "jules_lane_conflict"),
    );
  }

  // Jules comment conflict
  {
    const github = new FakeGitHub();
    github.comments = [
      {
        id: 10,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: '<!-- github-agent-router:{"owner":"a","state":"IN_PROGRESS","signature":"secret"} -->',
      },
    ];
    const coordinator = new FakeCoordinator();
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.ok(
      (plan.blockers as Array<{ code: string }>).some((b) => b.code === "jules_lane_conflict"),
    );
    assert.doesNotMatch(JSON.stringify(plan), /signature|secret/);
  }

  // Stale inventory
  {
    const github = new FakeGitHub();
    const coordinator = new FakeCoordinator();
    coordinator.inventoryError = new HandOnCoordinatorError(
      "inventory_stale",
      "target capability inventory is stale",
      503,
    );
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.equal(plan.eligibleRoute, null);
    assert.equal(coordinator.selectCalls, 0);
    assert.ok(
      (plan.blockers as Array<{ code: string }>).some((b) => b.code === "inventory_stale"),
    );
  }

  // Paid-only / no eligible route
  {
    const github = new FakeGitHub();
    const coordinator = new FakeCoordinator();
    coordinator.selectError = new HandOnCoordinatorError(
      "no_eligible_route",
      "no eligible approved non-paid route for target and task class",
      422,
    );
    const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const plan = await facade.plan({
      repository: "owner/repo",
      issue: 42,
      target: "workstation-a",
      taskClass: "audit",
    });
    assert.equal(plan.ready, false);
    assert.equal(plan.eligibleRoute, null);
    assert.ok(
      (plan.blockers as Array<{ code: string }>).some((b) => b.code === "no_eligible_route"),
    );
  }
});

test("handon_plan and handon_submit fail closed on unauthorized repo, target, or taskClass", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  await assert.rejects(
    () =>
      facade.plan({
        repository: "owner/disallowed",
        issue: 42,
        target: "workstation-a",
        taskClass: "audit",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "unauthorized_repository",
  );
  await assert.rejects(
    () =>
      facade.plan({
        repository: "owner/repo",
        issue: 42,
        target: "wrong-target",
        taskClass: "audit",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "unauthorized_target",
  );
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "device",
        idempotencyKey: "audit-key-001",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "unauthorized_task_class",
  );
  assert.equal(coordinator.submitCalls, 0);
});

test("handon_submit returns jobId and state only and enforces stale base, closed issue, and Jules conflict", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  const submitted = await facade.submit({
    repository: "owner/repo",
    issue: 42,
    baseSha: BASE_SHA,
    target: "workstation-a",
    taskClass: "audit",
    idempotencyKey: "audit-key-001",
    expiresAt: NOW + 3600,
  });

  assert.deepEqual(Object.keys(submitted).sort(), ["jobId", "state"]);
  assert.equal(submitted.jobId, deriveHandOnJobId("owner/repo", "audit-key-001"));
  assert.equal(submitted.state, "queued");
  assert.equal(github.inspectHarnessCalls, 0);

  // Stale base SHA
  github.headSha = MOVED_SHA;
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "audit-key-002",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "stale_base_sha",
  );
  github.headSha = BASE_SHA;

  // Closed issue
  github.issue = { ...github.issue, state: "closed" };
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "audit-key-003",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "issue_not_open",
  );
  github.issue = { ...github.issue, state: "open" };

  // Jules conflict
  github.issue = { ...github.issue, labels: ["jules-owner:b"] };
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "audit-key-004",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "jules_lane_conflict",
  );
  assert.equal(coordinator.submitCalls, 1);
});

test("handon_submit reconciles duplicate identical requests and rejects conflicting payloads", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  const first = await facade.submit({
    repository: "owner/repo",
    issue: 42,
    baseSha: BASE_SHA,
    target: "workstation-a",
    taskClass: "audit",
    idempotencyKey: "dup-key-1234",
  });
  assert.equal(coordinator.submitCalls, 1);

  // Advance job state in broker to prove duplicate call reconciles rather than resubmitting
  const tracked = coordinator.jobs.get(first.jobId)!;
  tracked.state = "claimed";

  const second = await facade.submit({
    repository: "owner/repo",
    issue: 42,
    baseSha: BASE_SHA,
    target: "workstation-a",
    taskClass: "audit",
    idempotencyKey: "dup-key-1234",
  });
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.state, "claimed");
  assert.equal(coordinator.submitCalls, 1);

  // Conflicting scope with same idempotencyKey must fail closed with 409
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "docs",
        idempotencyKey: "dup-key-1234",
      }),
    (err: unknown) =>
      err instanceof HandOnError && err.code === "idempotency_conflict" && err.status === 409,
  );
  assert.equal(coordinator.submitCalls, 1);
});

test("handon_submit reconciles uncertain 503 submission instead of blindly resubmitting", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  const jobId = deriveHandOnJobId("owner/repo", "uncertain-key-1");

  // Case 1: submit throws 503 after broker actually committed the job
  coordinator.jobs.set(jobId, {
    id: jobId,
    state: "queued",
    expires_at: NOW + 3600,
    claimed_at: null,
    reported_at: null,
    completed_at: null,
    run_id: null,
    task_id: null,
    dispatch_id: null,
    completion_outcome: null,
    receipt_sha256: null,
    expired: false,
  });
  coordinator.submitError = new HandOnCoordinatorError(
    "broker_unavailable",
    "broker unavailable",
    503,
  );
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  const reconciled = await facade.submit({
    repository: "owner/repo",
    issue: 42,
    baseSha: BASE_SHA,
    target: "workstation-a",
    taskClass: "audit",
    idempotencyKey: "uncertain-key-1",
  });
  assert.deepEqual(reconciled, { jobId, state: "queued" });

  // Case 2: submit throws 503 and status also fails -> fail closed with submission_uncertain
  coordinator.statusError = new HandOnCoordinatorError(
    "broker_unavailable",
    "broker still unavailable",
    503,
  );
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "uncertain-key-2",
      }),
    (err: unknown) =>
      err instanceof HandOnError &&
      err.code === "submission_uncertain" &&
      err.message.includes("handon_status"),
  );
});

test("handon_status enforces repository scoping and distinguishes worker completion from Git Fleet verification", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  const jobId = deriveHandOnJobId("owner/repo", "status-key-1");
  coordinator.jobs.set(jobId, {
    id: jobId,
    state: "completed",
    expires_at: NOW + 3600,
    claimed_at: NOW + 10,
    reported_at: NOW + 20,
    completed_at: NOW + 120,
    run_id: "run_abc123",
    task_id: "task_xyz789",
    dispatch_id: "dispatch_001",
    completion_outcome: "succeeded",
    receipt_sha256: RECEIPT_SHA,
    expired: false,
  });

  const status = await facade.status({ repository: "owner/repo", jobId });
  assert.equal(status.lifecyclePhase, "worker_completed");
  assert.equal(status.receiptSha256, RECEIPT_SHA);
  assert.deepEqual(status.verification, {
    workerCompleted: true,
    gitFleetVerified: false,
    mergedOrPromoted: false,
    status: "pending_git_fleet_verify_pr",
    note: "Worker completion is not Git Fleet verification, merge, or deployment approval.",
  });

  // Cross-repository probe must fail closed before contacting broker
  const priorCalls = coordinator.statusCalls;
  await assert.rejects(
    () => facade.status({ repository: "owner/other", jobId }),
    (err: unknown) =>
      err instanceof HandOnError && err.code === "job_scope_mismatch" && err.status === 403,
  );
  assert.equal(coordinator.statusCalls, priorCalls);

  // Expired unclaimed job
  const expiredId = deriveHandOnJobId("owner/repo", "status-key-2");
  coordinator.jobs.set(expiredId, {
    id: expiredId,
    state: "queued",
    expires_at: NOW - 10,
    claimed_at: null,
    reported_at: null,
    completed_at: null,
    run_id: null,
    task_id: null,
    dispatch_id: null,
    completion_outcome: null,
    receipt_sha256: null,
    expired: true,
  });
  const expiredStatus = await facade.status({ repository: "owner/repo", jobId: expiredId });
  assert.equal(expiredStatus.lifecyclePhase, "expired_unclaimed");
  assert.equal(
    (expiredStatus.verification as { workerCompleted: boolean }).workerCompleted,
    false,
  );
});

test("SubprocessHandOnCoordinator enforces inventory freshness, target binding, env isolation, cleanup, and error redaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "handon-test-"));
  try {
    const invPath = join(dir, "inventory.json");
    const routesPath = join(dir, "routes.json");
    await writeFile(routesPath, "[]");

    const baseCfg = makeHandOnConfig({
      routesPath,
      capabilitySource: {
        mode: "inventory_file",
        inventoryPath: invPath,
        maxAgeSeconds: 300,
      },
    });

    // Missing inventory
    {
      const coord = new SubprocessHandOnCoordinator(baseCfg, async () => ({
        stdout: "{}",
        stderr: "",
      }));
      await assert.rejects(
        () => coord.checkInventory("workstation-a", NOW),
        (err: unknown) => err instanceof HandOnCoordinatorError && err.code === "inventory_missing",
      );
    }

    // Stale probed_at
    await writeFile(
      invPath,
      JSON.stringify({
        target: "workstation-a",
        probed_at: NOW - 600,
        runtime_ready: true,
        installed_agents: ["codex"],
        catalogs: {},
      }),
    );
    await utimes(invPath, new Date(NOW * 1000), new Date(NOW * 1000));
    {
      const coord = new SubprocessHandOnCoordinator(baseCfg, async () => ({
        stdout: "{}",
        stderr: "",
      }));
      await assert.rejects(
        () => coord.checkInventory("workstation-a", NOW),
        (err: unknown) => err instanceof HandOnCoordinatorError && err.code === "inventory_stale",
      );
    }

    // Wrong target
    await writeFile(
      invPath,
      JSON.stringify({
        target: "workstation-b",
        probed_at: NOW - 10,
        runtime_ready: true,
        installed_agents: ["codex"],
        catalogs: {},
      }),
    );
    await utimes(invPath, new Date(NOW * 1000), new Date(NOW * 1000));
    {
      const coord = new SubprocessHandOnCoordinator(baseCfg, async () => ({
        stdout: "{}",
        stderr: "",
      }));
      await assert.rejects(
        () => coord.checkInventory("workstation-a", NOW),
        (err: unknown) =>
          err instanceof HandOnCoordinatorError && err.code === "inventory_target_mismatch",
      );
    }

    // Multi-target fresh inventory + env isolation + temp dir cleanup + error redaction
    await writeFile(
      invPath,
      JSON.stringify({
        targets: {
          "workstation-a": {
            probed_at: NOW - 25,
            runtime_ready: true,
            installed_agents: ["codex"],
            catalogs: { codex: { discovery_supported: true, models: { "gpt-5.3-codex": ["low"] } } },
          },
        },
      }),
    );
    await utimes(invPath, new Date(NOW * 1000), new Date(NOW * 1000));

    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    let observedTempDir: string | null = null;
    const fakeExec: ExecFileLike = async (_file, args, options) => {
      calls.push({ args, env: options.env });
      const cmd = args[2];
      const taskFlagIdx = args.indexOf("--task");
      if (taskFlagIdx >= 0 && args[taskFlagIdx + 1]) {
        observedTempDir = join(args[taskFlagIdx + 1]!, "..");
      }
      if (cmd === "sign") {
        assert.equal(options.env.ORCA_JOB_KEY_HEX, baseCfg.jobKeyHex);
        assert.equal(options.env.BROKER_SUBMIT_TOKEN, undefined);
        assert.equal(options.env.GITHUB_TOKEN, undefined);
        return { stdout: "", stderr: "" };
      }
      if (cmd === "submit") {
        assert.equal(options.env.BROKER_SUBMIT_TOKEN, baseCfg.brokerSubmitToken);
        assert.equal(options.env.ORCA_JOB_KEY_HEX, undefined);
        assert.equal(options.env.GITHUB_TOKEN, undefined);
        return {
          stdout: JSON.stringify({ job_id: "handon-123", state: "queued" }),
          stderr: "",
        };
      }
      throw new Error(`unexpected cmd ${cmd}`);
    };

    const coord = new SubprocessHandOnCoordinator(baseCfg, fakeExec);
    const submitRes = await coord.signAndSubmit(
      {
        repository: "owner/repo",
        issue: 42,
        base_sha: BASE_SHA,
        task_class: "audit",
        target: "workstation-a",
        expires_at: NOW + 3600,
        job_id: "handon-123",
      },
      NOW,
    );
    assert.deepEqual(submitRes, { job_id: "handon-123", state: "queued" });
    assert.equal(calls.length, 2);
    assert.ok(observedTempDir);
    await assert.rejects(() => stat(observedTempDir!), { code: "ENOENT" });

    // Error redaction: raw secret, path, and stderr details must never surface
    const failingExec: ExecFileLike = async () => {
      const err = new Error("Command failed") as Error & { stderr?: string };
      err.stderr = `orca-jobs error: broker request failed (HTTP 401) token=${baseCfg.brokerSubmitToken} path=/var/private/secret.json`;
      throw err;
    };
    const failingCoord = new SubprocessHandOnCoordinator(baseCfg, failingExec);
    await assert.rejects(
      () => failingCoord.getStatus("handon-123"),
      (err: unknown) => {
        assert.ok(err instanceof HandOnCoordinatorError);
        assert.equal(err.code, "broker_unauthorized");
        assert.equal(err.status, 401);
        assert.doesNotMatch(err.message, /submit-token|private|secret\.json/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("MCP server omits handon_* tools by default and exposes accurate annotations when enabled", async () => {
  const github = new FakeGitHub();
  const routerFacade = new RouterFacade(github);

  // Disabled (default)
  {
    const server = createMcpServer(routerFacade, null);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["router_continue", "router_delegate", "router_route_existing", "router_status"],
    );
    await client.close();
    await server.close();
  }

  // Enabled
  {
    const coordinator = new FakeCoordinator();
    const handOnFacade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);
    const server = createMcpServer(routerFacade, handOnFacade);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.deepEqual(
      [...byName.keys()].sort(),
      [
        "handon_plan",
        "handon_status",
        "handon_submit",
        "router_continue",
        "router_delegate",
        "router_route_existing",
        "router_status",
      ],
    );

    assert.equal(byName.get("handon_plan")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("handon_plan")?.annotations?.destructiveHint, false);
    assert.equal(byName.get("handon_plan")?.annotations?.idempotentHint, true);

    assert.equal(byName.get("handon_submit")?.annotations?.readOnlyHint, false);
    assert.equal(byName.get("handon_submit")?.annotations?.destructiveHint, false);
    assert.equal(byName.get("handon_submit")?.annotations?.idempotentHint, true);

    assert.equal(byName.get("handon_status")?.annotations?.readOnlyHint, true);
    assert.equal(byName.get("handon_status")?.annotations?.destructiveHint, false);
    assert.equal(byName.get("handon_status")?.annotations?.idempotentHint, true);

    // Malformed baseSha rejected by MCP input schema validation
    const malformedRes = await client.callTool({
      name: "handon_submit",
      arguments: {
        repository: "owner/repo",
        issue: 42,
        baseSha: "not-a-sha",
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "mcp-key-0001",
      },
    });
    assert.equal(malformedRes.isError, true);

    // Extra unauthorized override fields (e.g. paid, command, routesPath) rejected by strict schema
    const overrideRes = await client.callTool({
      name: "handon_submit",
      arguments: {
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "mcp-key-override",
        paid: true,
        command: "echo pwned",
      },
    });
    assert.equal(overrideRes.isError, true);

    // Valid end-to-end MCP plan -> submit -> status flow
    const planRes = await client.callTool({
      name: "handon_plan",
      arguments: {
        repository: "owner/repo",
        issue: 42,
        target: "workstation-a",
        taskClass: "audit",
      },
    });
    assert.notEqual(planRes.isError, true);
    const planPayload = JSON.parse(
      ((planRes.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
    );
    assert.equal(planPayload.success, true);
    assert.equal(planPayload.data.ready, true);

    const submitRes = await client.callTool({
      name: "handon_submit",
      arguments: {
        repository: "owner/repo",
        issue: 42,
        baseSha: planPayload.data.baseSha,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "mcp-key-0001",
        expiresAt: planPayload.data.proposedExpiresAt,
      },
    });
    assert.notEqual(submitRes.isError, true);
    const submitPayload = JSON.parse(
      ((submitRes.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
    );
    assert.deepEqual(Object.keys(submitPayload.data).sort(), ["jobId", "state"]);

    const statusRes = await client.callTool({
      name: "handon_status",
      arguments: {
        repository: "owner/repo",
        jobId: submitPayload.data.jobId,
      },
    });
    assert.notEqual(statusRes.isError, true);
    const statusPayload = JSON.parse(
      ((statusRes.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
    );
    assert.equal(statusPayload.data.state, "queued");
    assert.equal(statusPayload.data.verification.gitFleetVerified, false);

    await client.close();
    await server.close();
  }
});

test("handon_submit stays blocked after broker 409 conflict and handon_status maps all lifecycle states", async () => {
  const github = new FakeGitHub();
  const coordinator = new FakeCoordinator();
  coordinator.submitError = new HandOnCoordinatorError("broker_conflict", "conflict", 409);
  const facade = new HandOnFacade(github, coordinator, makeHandOnConfig(), () => NOW);

  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "conflict-key-01",
      }),
    (err: unknown) => err instanceof HandOnError && err.code === "job_conflict" && err.status === 409,
  );

  // Even if broker later clears error, same conflicted key remains rejected
  coordinator.submitError = null;
  await assert.rejects(
    () =>
      facade.submit({
        repository: "owner/repo",
        issue: 42,
        baseSha: BASE_SHA,
        target: "workstation-a",
        taskClass: "audit",
        idempotencyKey: "conflict-key-01",
      }),
    (err: unknown) =>
      err instanceof HandOnError && err.code === "idempotency_conflict" && err.status === 409,
  );

  // Verify every broker lifecycle state classification
  const cases: Array<{
    state: string;
    outcome: string | null;
    expectedPhase: string;
    expectedVerification: string;
  }> = [
    { state: "claimed", outcome: null, expectedPhase: "claimed", expectedVerification: "not_completed" },
    {
      state: "launch_reported",
      outcome: null,
      expectedPhase: "launched",
      expectedVerification: "not_completed",
    },
    {
      state: "blocked",
      outcome: null,
      expectedPhase: "blocked",
      expectedVerification: "blocked_before_launch",
    },
    {
      state: "failed",
      outcome: "failed",
      expectedPhase: "worker_failed",
      expectedVerification: "worker_failed",
    },
    {
      state: "ambiguous",
      outcome: "unverifiable",
      expectedPhase: "ambiguous",
      expectedVerification: "ambiguous_requires_reconciliation",
    },
  ];

  for (const [idx, c] of cases.entries()) {
    const id = deriveHandOnJobId("owner/repo", `lifecycle-key-${idx}`);
    coordinator.jobs.set(id, {
      id,
      state: c.state,
      expires_at: NOW + 3600,
      claimed_at: NOW + 5,
      reported_at: NOW + 10,
      completed_at: c.outcome ? NOW + 20 : null,
      run_id: null,
      task_id: null,
      dispatch_id: null,
      completion_outcome: c.outcome,
      receipt_sha256: null,
      expired: false,
    });
    const res = await facade.status({ repository: "owner/repo", jobId: id });
    assert.equal(res.lifecyclePhase, c.expectedPhase);
    const verification = res.verification as {
      workerCompleted: boolean;
      gitFleetVerified: boolean;
      mergedOrPromoted: boolean;
      status: string;
    };
    assert.equal(verification.workerCompleted, false);
    assert.equal(verification.gitFleetVerified, false);
    assert.equal(verification.mergedOrPromoted, false);
    assert.equal(verification.status, c.expectedVerification);
  }
});

test("SubprocessHandOnCoordinator isolates selectRoute env, supports local_orca mode, and validates broker status fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "handon-coord-test-"));
  try {
    const invPath = join(dir, "inventory.json");
    const routesPath = join(dir, "routes.json");
    await writeFile(routesPath, "[]");
    await writeFile(
      invPath,
      JSON.stringify({
        target: "workstation-a",
        probed_at: NOW - 5,
        runtime_ready: true,
        installed_agents: ["codex"],
        catalogs: {},
      }),
    );
    await utimes(invPath, new Date(NOW * 1000), new Date(NOW * 1000));

    // selectRoute must never receive signing key, broker token, or GitHub token
    const fileCfg = makeHandOnConfig({
      routesPath,
      capabilitySource: { mode: "inventory_file", inventoryPath: invPath, maxAgeSeconds: 300 },
    });
    const coord = new SubprocessHandOnCoordinator(fileCfg, async (_file, args, options) => {
      assert.equal(args[2], "select");
      assert.equal(options.env.ORCA_JOB_KEY_HEX, undefined);
      assert.equal(options.env.BROKER_SUBMIT_TOKEN, undefined);
      assert.equal(options.env.GITHUB_TOKEN, undefined);
      assert.equal(options.env.PYTHONPATH, fileCfg.coordinatorPythonPath);
      return {
        stdout: JSON.stringify({
          id: "route-1",
          agent: "codex",
          model: "gpt-5.3-codex",
          effort: "low",
          paid: false,
        }),
        stderr: "",
      };
    });
    const selected = await coord.selectRoute(
      {
        repository: "owner/repo",
        issue: 1,
        base_sha: BASE_SHA,
        task_class: "audit",
        target: "workstation-a",
        expires_at: NOW + 3600,
        job_id: "plan-preview",
      },
      NOW,
    );
    assert.deepEqual(selected, {
      id: "route-1",
      agent: "codex",
      model: "gpt-5.3-codex",
      effort: "low",
    });

    // local_orca mode checkInventory
    const localCfg = makeHandOnConfig({
      routesPath,
      capabilitySource: { mode: "local_orca", orcaPath: "/usr/local/bin/orca" },
    });
    const localCoord = new SubprocessHandOnCoordinator(localCfg, async (_file, args, options) => {
      assert.deepEqual(args, [
        "-m",
        "github_agent_router.orca_jobs",
        "probe",
        "--orca",
        "/usr/local/bin/orca",
      ]);
      assert.equal(options.env.ORCA_JOB_KEY_HEX, undefined);
      assert.equal(options.env.BROKER_SUBMIT_TOKEN, undefined);
      return {
        stdout: JSON.stringify({ runtime_ready: false, installed_agents: [], catalogs: {} }),
        stderr: "",
      };
    });
    const probeStatus = await localCoord.checkInventory("workstation-a", NOW);
    assert.equal(probeStatus.source, "local_orca");
    assert.equal(probeStatus.runtimeReady, false);

    // getStatus rejects malformed/unexpected dispatch_id from untrusted broker payload
    const badBrokerCoord = new SubprocessHandOnCoordinator(fileCfg, async () => ({
      stdout: JSON.stringify({
        id: "handon-123",
        state: "launch_reported",
        expires_at: NOW + 3600,
        claimed_at: NOW,
        reported_at: NOW + 1,
        completed_at: null,
        run_id: null,
        task_id: null,
        dispatch_id: "../../etc/passwd",
        completion_outcome: null,
        receipt_sha256: null,
        expired: false,
      }),
      stderr: "",
    }));
    await assert.rejects(
      () => badBrokerCoord.getStatus("handon-123"),
      (err: unknown) => err instanceof HandOnCoordinatorError && err.code === "broker_invalid",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
