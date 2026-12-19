import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { GitHubClient } from "../src/github.js";

const PINNED_SHA = "64cf1cab0cc91a9359c43384713595ecca07f86c";
const OTHER_SHA = "1".repeat(40);

class StubGitHubClient extends GitHubClient {
  constructor(
    private readonly repoMeta: { default_branch: string; archived?: boolean },
    private readonly workflowText: string | null,
  ) {
    super(
      loadConfig({
        GITHUB_TOKEN: "token",
        ALLOWED_REPOS: "johnyoonh/github-agent-router,owner/target",
        ROUTER_REPOSITORY: "johnyoonh/github-agent-router",
      }),
    );
  }

  override async getRepository() {
    return this.repoMeta;
  }

  override async getFileText() {
    return this.workflowText;
  }
}

test("inspectHarness accepts local reusable self-workflow on router repository", async () => {
  const workflow = [
    "name: Jules Router",
    "jobs:",
    "  jules:",
    "    uses: ./.github/workflows/reusable-router.yml",
    "    with:",
    "      router_ref: ${{ github.workflow_sha }}",
  ].join("\n");
  const client = new StubGitHubClient({ default_branch: "main" }, workflow);
  const info = await client.inspectHarness("johnyoonh/github-agent-router");
  assert.deepEqual(info, {
    ready: true,
    mode: "router-self",
    routerRef: "github.workflow_sha",
    defaultBranch: "main",
  });
});

test("inspectHarness accepts managed SHA-pinned workflow on router repository", async () => {
  const workflow = [
    "# Managed by github-agent-router; schema=1",
    "name: Jules Router",
    "jobs:",
    "  jules:",
    `    uses: johnyoonh/github-agent-router/.github/workflows/reusable-router.yml@${PINNED_SHA}`,
    "    with:",
    `      router_ref: ${PINNED_SHA}`,
  ].join("\n");
  const client = new StubGitHubClient({ default_branch: "main" }, workflow);
  const info = await client.inspectHarness("johnyoonh/github-agent-router");
  assert.deepEqual(info, {
    ready: true,
    mode: "managed",
    routerRef: PINNED_SHA,
    defaultBranch: "main",
  });
});

test("inspectHarness rejects unmanaged, floating, or mismatched self-workflow on router repository", async () => {
  const unmanaged = [
    "name: Jules Router",
    "jobs:",
    "  jules:",
    "    uses: johnyoonh/github-agent-router/.github/workflows/reusable-router.yml@main",
  ].join("\n");
  const unmanagedInfo = await new StubGitHubClient({ default_branch: "main" }, unmanaged).inspectHarness(
    "johnyoonh/github-agent-router",
  );
  assert.equal(unmanagedInfo.ready, false);
  assert.equal(unmanagedInfo.mode, "invalid");

  const floatingManaged = [
    "# Managed by github-agent-router; schema=1",
    "jobs:",
    "  jules:",
    "    uses: johnyoonh/github-agent-router/.github/workflows/reusable-router.yml@main",
    "    with:",
    "      router_ref: main",
  ].join("\n");
  const floatingInfo = await new StubGitHubClient(
    { default_branch: "main" },
    floatingManaged,
  ).inspectHarness("johnyoonh/github-agent-router");
  assert.equal(floatingInfo.ready, false);
  assert.match(String(floatingInfo.reason), /full commit SHA/);

  const mismatchedManaged = [
    "# Managed by github-agent-router; schema=1",
    "jobs:",
    "  jules:",
    `    uses: johnyoonh/github-agent-router/.github/workflows/reusable-router.yml@${PINNED_SHA}`,
    "    with:",
    `      router_ref: ${OTHER_SHA}`,
  ].join("\n");
  const mismatchedInfo = await new StubGitHubClient(
    { default_branch: "main" },
    mismatchedManaged,
  ).inspectHarness("johnyoonh/github-agent-router");
  assert.equal(mismatchedInfo.ready, false);
  assert.match(String(mismatchedInfo.reason), /router_ref does not match/);
});

test("inspectHarness enforces managed SHA-pinned workflow on target repositories", async () => {
  const missing = await new StubGitHubClient({ default_branch: "main" }, null).inspectHarness(
    "owner/target",
  );
  assert.equal(missing.ready, false);
  assert.equal(missing.mode, "missing");

  const valid = [
    "# Managed by github-agent-router; schema=1",
    "jobs:",
    "  jules:",
    `    uses: johnyoonh/github-agent-router/.github/workflows/reusable-router.yml@${PINNED_SHA}`,
    "    with:",
    `      router_ref: ${PINNED_SHA}`,
  ].join("\n");
  const ok = await new StubGitHubClient({ default_branch: "main" }, valid).inspectHarness(
    "owner/target",
  );
  assert.deepEqual(ok, {
    ready: true,
    mode: "managed",
    routerRef: PINNED_SHA,
    defaultBranch: "main",
  });
});
