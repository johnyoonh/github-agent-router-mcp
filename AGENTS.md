# Agent policy

## Architectural boundary

- This repository is an MCP facade for `johnyoonh/github-agent-router`. It is not an independent Jules orchestrator.
- Never call the Jules REST API from this repository and never store Jules API keys here.
- For the Jules lane (`router_delegate`, `router_route_existing`, `router_continue`, `router_status`):
  - State-changing MCP tools must signal work through GitHub issues, pull requests, labels, or comments so `github-agent-router` and its GitHub Actions workflow remain the routing, serialization, recovery, and sticky-account authority.
  - Before dispatching or continuing work, verify the target repository has the managed, SHA-pinned `.github/workflows/jules-router.yml` harness (or is the router repository using its self workflow). Fail closed when the harness is missing or unpinned.
- Keep repository access allowlisted with `ALLOWED_REPOS`; do not add wildcard repository access.
- Do not expose credentials, router state signatures, job signatures, operation IDs, raw receipts, private workstation paths, or raw private GitHub/broker response bodies in MCP responses or logs.

## HandOn lane (opt-in policy amendment)

- The HandOn/Orca lane (`handon_plan`, `handon_submit`, `handon_status`) is opt-in and disabled by default (`HANDON_ENABLED=true` required to register its tools).
- When enabled, the HandOn lane may invoke **only** the operator-pinned canonical `github_agent_router.orca_jobs` coordinator and configured Orca broker for authenticated route selection, envelope signing, job submission, and status lookup.
- The HandOn lane does not require `.github/workflows/jules-router.yml`, and it must never call Jules directly or add `jules:run`, `repository_dispatch`, or GitHub Actions triggers.
- HandOn tools must independently enforce explicit `HANDON_ALLOWED_REPOS` (subset of `ALLOWED_REPOS`), `HANDON_ALLOWED_TARGETS`, `HANDON_ALLOWED_TASK_CLASSES`, open non-PR issue validation, exact pinned `baseSha` verification, fresh target capability inventory, and mutual exclusion with active Jules-lane ownership.
- Reuse the canonical coordinator through a pinned adapter; do not add a parallel TypeScript signer or model selector, do not allow paid route overrides, and never let MCP input select secrets, executables, local policy files, arbitrary commands, prompts, paths, or URLs.
- Keep worker completion distinct from Git Fleet verification and merge/promotion authority.

## Integration discipline

- Preserve the public MCP tool names and input shapes unless a coordinated ChatGPT app refresh is planned.
- Prefer idempotent mutations when possible. If a partial write or uncertain broker submission occurs, reconcile or return a recovery instruction instead of blindly retrying and creating duplicate work.
- `router_continue` must use a `/jules ...` source comment; it must not message Jules directly.
- Local worktree synchronization and local evidence remain responsibilities of git-fleet/chatgpt-opencli, not this service.

## Verification

- Run `npm test` before opening or updating a pull request.
- Keep implementation changes on a focused task branch and merge through a pull request.
