# github-agent-router-mcp

A small Model Context Protocol (MCP) facade for `johnyoonh/github-agent-router`.

The service intentionally **does not call Jules directly**. ChatGPT signals work through GitHub, and the existing router GitHub Action remains authoritative for Jules account selection, sticky sessions, serialization, signed state, recovery, certification, and handoff.

## Architecture

```text
ChatGPT.com
    |
    | MCP (Streamable HTTP)
    v
github-agent-router-mcp
    |
    | GitHub issue / label / comment
    v
target repository GitHub Actions
    |
    v
github-agent-router
    |
    +--> Jules account A
    +--> Jules account B
    |
    +--> chatgpt:handoff --> git-fleet / chatgpt-opencli when local evidence is needed
```

The MCP layer refuses to dispatch into a target repository unless the default branch contains the router-managed, full-SHA-pinned `.github/workflows/jules-router.yml`. The router repository itself is accepted when it uses its local reusable workflow.

## MCP tools

### Jules lane (default)

| Tool | Mutation | Purpose |
| --- | --- | --- |
| `router_delegate` | yes | Create a focused GitHub issue, then add `jules:run` so the GitHub Actions router owns dispatch. |
| `router_route_existing` | yes, idempotent | Add `jules:run` to an existing issue or PR. |
| `router_continue` | yes | Post a `/jules ...` follow-up to an already routed issue/PR. |
| `router_status` | no | Read harness readiness, labels, and a sanitized view of the latest router state. |

There is deliberately no raw `approvePlan`, `createSession`, or `sendMessage` tool. Those would bypass the router state machine.

### HandOn/Orca lane (opt-in, disabled by default)

Registered only when `HANDON_ENABLED=true`. Calls the operator-pinned canonical `github_agent_router.orca_jobs` coordinator and configured Orca broker without requiring `.github/workflows/jules-router.yml` or touching Jules/GitHub Actions.

| Tool | Mutation | Purpose |
| --- | --- | --- |
| `handon_plan` | no | Validate allowlisted repository, target, task class, open GitHub issue, current base SHA, Jules-lane mutual exclusion, fresh target capability inventory, and eligible non-paid route without launching. |
| `handon_submit` | yes, idempotent | Re-verify scope, exact `baseSha`, open issue, fresh inventory, and Jules-lane mutual exclusion; sign and submit through the pinned coordinator with a stable caller `idempotencyKey`; return `jobId` and broker `state` only. |
| `handon_status` | no | Read repository-scoped, sanitized queue/claim/launch/completion status from the broker, explicitly distinguishing worker completion from Git Fleet verification and merge/promotion. |

## Configuration

Required:

```bash
export GITHUB_TOKEN=...
export ALLOWED_REPOS=owner/repo,owner/another-repo
```

Optional:

```bash
export HOST=127.0.0.1
export PORT=8787
export MCP_ALLOWED_ORIGINS=https://example.internal
export ROUTER_REPOSITORY=johnyoonh/github-agent-router
export ROUTER_WORKFLOW_PATH=.github/workflows/jules-router.yml
```

Optional HandOn/Orca lane (disabled by default; set `HANDON_ENABLED=true` to register `handon_*` tools):

```bash
export HANDON_ENABLED=true
export HANDON_ALLOWED_REPOS=owner/repo
export HANDON_ALLOWED_TARGETS=workstation-a
export HANDON_ALLOWED_TASK_CLASSES=audit,docs
export HANDON_BROKER_URL=https://broker.example
export HANDON_BROKER_SUBMIT_TOKEN=replace-with-32-to-256-char-submit-token
export HANDON_JOB_KEY_HEX=replace-with-64-plus-hex-char-signing-key
export HANDON_ROUTES_PATH=/path/to/routes.json
export HANDON_PYTHON_BIN=/path/to/python3
export HANDON_COORDINATOR_PYTHONPATH=/path/to/github-agent-router/src

# Configure exactly one target capability source (fail-closed; no silent fallback):
export HANDON_INVENTORY_PATH=/path/to/inventory.json
export HANDON_INVENTORY_MAX_AGE_SECONDS=900
# OR for a locally colocated workstation coordinator:
# export HANDON_ORCA_PATH=/path/to/orca

# Optional bounds:
export HANDON_DEFAULT_TTL_SECONDS=3600
export HANDON_MAX_TTL_SECONDS=14400
export HANDON_COMMAND_TIMEOUT_MS=30000
```

`ALLOWED_REPOS` is mandatory and does not support wildcards. `HANDON_ALLOWED_REPOS` must also be explicit (no wildcards) and a subset of `ALLOWED_REPOS`.

The server binds to loopback by default. A non-loopback bind is rejected unless `MCP_TRUSTED_PROXY=true` is explicitly set. That override is intended only when an authenticated reverse proxy or equivalent trusted boundary is in front of the process.

## Run locally

```bash
npm install
npm test
npm start
```

Endpoints:

- `GET /healthz` — basic process health only; does not test GitHub credentials.
- `POST|GET|DELETE /mcp` — MCP Streamable HTTP endpoint.

## Connect from ChatGPT.com

For ChatGPT Business developer mode, keep this service private on loopback and connect the local `/mcp` endpoint through OpenAI's **Secure MCP Tunnel** (`tunnel-client`). This avoids exposing a public endpoint or putting a GitHub write token behind an unauthenticated URL.

If this server is deployed on a non-loopback host, it fails closed unless both `MCP_TRUSTED_PROXY=true` and `MCP_AUTH_MODE=oauth2` are configured (`MCP_OAUTH_ISSUER`, `MCP_OAUTH_AUDIENCE`, `MCP_OAUTH_JWKS_URI`, `MCP_OAUTH_ALLOWED_SUBJECTS`, `MCP_OAUTH_REQUIRED_SCOPES`). `MCP_TRUSTED_PROXY=true` and `Origin` checks alone are never accepted as authentication.

See [docs/HANDON_OPERATIONS.md](docs/HANDON_OPERATIONS.md) for the full Secure MCP Tunnel setup, OAuth 2.1 resource-server settings, secret separation, Git Fleet exact-candidate verification contract, and rollback/revocation runbook.

## Provision a target repository first

The target repository must already have the router harness merged on its default branch. Provision it from `github-agent-router` using the reviewed full router commit SHA. The MCP service will fail closed if it sees a missing, unmanaged, floating, or inconsistent workflow reference.

## Why not embed jules-dispatch?

`@yuuqq/jules-dispatch` is a useful reference for MCP ergonomics and current Jules interaction states, but installing it as the execution layer here would create a second Jules control plane. This service keeps only the MCP/GitHub adapter and leaves all Jules API access in `github-agent-router`.
