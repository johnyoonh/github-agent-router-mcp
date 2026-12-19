# HandOn Operations, Security, and Verification Contract

This runbook documents how to activate, operate, verify, and roll back the opt-in HandOn/Orca lane in `github-agent-router-mcp` for ChatGPT.com.

## 1. Transport and Authentication Model

### Preferred: Loopback + OpenAI Secure MCP Tunnel (ChatGPT Business)

Keep `github-agent-router-mcp` bound strictly to `127.0.0.1:8787` (`MCP_AUTH_MODE=none`) and expose it only over an outbound-only OpenAI Secure MCP Tunnel (`tunnel-client`):

1. Create a workspace-scoped tunnel in OpenAI Platform Tunnels management.
2. Create a least-privilege, time-bounded runtime API key (`Tunnels: Read + Use` only; all other permissions `None`) and store it in a `0600` local secret file or secret manager.
3. Initialize and validate the `tunnel-client` profile:
   ```bash
   tunnel-client init \
     --profile github-agent-router-mcp \
     --sample sample_mcp_remote_no_auth \
     --tunnel-id tunnel_example \
     --mcp-server-url http://127.0.0.1:8787/mcp \
     --health-listen-addr 127.0.0.1:8788
   tunnel-client doctor --profile github-agent-router-mcp --explain
   ```
4. Register the tunnel as a custom MCP server in ChatGPT Plugins (recommended display name: `HandOn` so chats can invoke `@HandOn`).

### Public / Non-Loopback Deployment: Mandatory OAuth 2.1 Resource Server

Any non-loopback bind (`HOST` other than `127.0.0.1`, `localhost`, or `::1`) fails closed unless **both** `MCP_TRUSTED_PROXY=true` and `MCP_AUTH_MODE=oauth2` are explicitly configured. `MCP_TRUSTED_PROXY` and `Origin` validation alone are never sufficient authentication.

Required OAuth 2.1 variables:

```bash
export MCP_TRUSTED_PROXY=true
export MCP_AUTH_MODE=oauth2
export MCP_OAUTH_ISSUER=https://issuer.example
export MCP_OAUTH_AUDIENCE=https://mcp.example/mcp
export MCP_OAUTH_JWKS_URI=https://issuer.example/.well-known/jwks.json
export MCP_OAUTH_ALLOWED_SUBJECTS=owner-subject-id
export MCP_OAUTH_REQUIRED_SCOPES=mcp:use
```

Runtime transport guards enforced on every `POST`, `GET`, and `DELETE /mcp` request (including `initialize` and session reuse):
- RS256/ES256 JWT signature verification via JWKS, plus strict `iss`, `aud`, `exp`, `nbf`, `iat`, `sub`, and required-scope checks.
- Principal-bound sessions (`403` on cross-user session reuse across `POST`, `GET`, and `DELETE`).
- Bounded sessions (`MCP_MAX_SESSIONS`, `MCP_SESSION_IDLE_TTL_MS`, `MCP_SESSION_MAX_TTL_MS`), body size caps (`MCP_MAX_BODY_BYTES`), and request timeouts (`MCP_REQUEST_TIMEOUT_MS`).
- RFC 9728 Protected Resource Metadata at `/.well-known/oauth-protected-resource` (only served when `MCP_AUTH_MODE=oauth2`; returns `404` in loopback tunnel mode).
- Redacted structured JSON audit logs containing hashed principals and short session prefixes only—never bearer tokens, GitHub tokens, HMAC keys, signatures, or raw bodies.

## 2. Secret Separation and Broker Boundary

Keep all four runtime credentials distinct and provisioned exclusively through the operator secret manager or `0600` local files (never committed to Git, issues, prompts, query strings, or logs):

| Credential | Scope | Holder |
| --- | --- | --- |
| `CONTROL_PLANE_API_KEY` | OpenAI Secure MCP Tunnel runtime (`Tunnels: Read + Use` only, time-bounded expiry) | `tunnel-client` |
| `HANDON_BROKER_SUBMIT_TOKEN` | Broker `/v1/jobs` and `/v1/status` | `github-agent-router-mcp` (`orca_jobs.py` submit/status child process only) |
| `BROKER_TARGET_TOKEN` | Broker `/v1/claim`, `/v1/report`, `/v1/complete` for one target | Workstation `git-fleet orca-dispatch` poller only |
| `HANDON_JOB_KEY_HEX` / `ORCA_JOB_KEY_HEX` | Dedicated >=32-byte HMAC-SHA256 signing/verification key | Canonical coordinator (`sign`) and workstation executor (`verify`) only; never stored in the broker |

The isolated Cloudflare D1 broker (`johnyoonh/github-agent-router/orca-broker`) stores only signed envelopes and sanitized lifecycle states. Deploy it in an isolated Worker/D1 environment without modifying unrelated production Workers or databases.

## 3. Workstation Outbound-Poll Model and macOS Persistence

The workstation remains strictly outbound-poll only:
- No inbound ports opened on the workstation.
- Periodic polling (`git-fleet orca-dispatch poll --once --execute` + `monitor`) validates HMAC signature, pinned `base_sha`, clean checkout, live Orca availability, and trusted local `spec_templates` before launching a supervised worker with `--setup skip` and `--worktree new-child`.
- On macOS, launch background services (`github-agent-router-mcp`, `tunnel-client`, and periodic `git-fleet orca-dispatch` polling) through a signed helper `.app` bundle (for example `~/Applications/Git Sync.app/Contents/MacOS/Git Sync`) rather than raw `/bin/bash` or `/bin/zsh` LaunchAgent entries.

## 4. Lifecycle States and Git Fleet Exact-Candidate Verification Contract

`handon_status` strictly separates worker execution from repository verification and promotion:

| Broker `state` | `lifecyclePhase` | `verification.status` | Meaning |
| --- | --- | --- | --- |
| `queued` (`expired: false`) | `queued` | `not_completed` | Accepted by broker; awaiting workstation claim |
| `queued` (`expired: true`) | `expired_unclaimed` | `not_completed` | Expired before claim; never claimed or auto-retried |
| `claimed` | `claimed` | `not_completed` | Reserved atomically by target workstation |
| `launch_reported` | `launched` | `not_completed` | Supervised Orca worker started (`runId`, `taskId`, `dispatchId`) |
| `blocked` | `blocked` | `blocked_before_launch` | Rejected before worker launch by local policy/preconditions |
| `completed` (`succeeded`) | `worker_completed` | `pending_git_fleet_verify_pr` | Worker finished and reported `receiptSha256`; **not verified, merged, or deployed** |
| `failed` | `worker_failed` | `worker_failed` | Worker exited or failed |
| `ambiguous` | `ambiguous` | `ambiguous_requires_reconciliation` | Uncertain launch/outcome; requires operator inspection, never auto-retried |

### Integration Contract for Implementation Jobs

For any `implementation`, `docs`, or `security` job that produces a candidate branch or pull request:
1. **Worker completion is untrusted evidence only**: `handon_status` always returns `gitFleetVerified: false`, `mergedOrPromoted: false`, and `status: "pending_git_fleet_verify_pr"` even when `workerCompleted: true` and `receiptSha256` is present.
2. **Exact-candidate verification belongs exclusively to `git-fleet verify-pr`**:
   - Bind verification to the exact PR head commit SHA and base SHA from the worktree/PR, never a moving branch name.
   - Run the repository's configured local verification suite and record a revision-bound exact-candidate receipt under the operator's trusted Git Fleet state directory.
3. **No unattended merge or production promotion**: `github-agent-router-mcp` exposes no cancellation, retry, verification, merge, or deployment tools. Promotion occurs only after exact-candidate verification passes and satisfies the repository's branch protection and operator approval gates.

## 5. Rollback, Disable, and Revocation Procedure

To immediately disable HandOn dispatch while preserving the legacy Jules lane:
1. Set `HANDON_ENABLED=false` (or unset it) in the MCP server environment and restart `github-agent-router-mcp`.
2. Click **Refresh tools** in ChatGPT Plugin settings so `handon_plan`, `handon_submit`, and `handon_status` are removed from tool discovery.

To completely sever remote ChatGPT access and revoke credentials:
1. Unload local LaunchAgents / stop `tunnel-client`, `github-agent-router-mcp`, and the `git-fleet` poller.
2. Disconnect or delete the custom MCP app in ChatGPT Plugin settings (`https://chatgpt.com/settings/plugins-settings`).
3. Delete the tunnel in OpenAI Platform (`https://platform.openai.com/settings/organization/tunnels`) and revoke the runtime `Tunnels` API key (`https://platform.openai.com/settings/organization/api-keys`).
4. Disable the broker (`BROKER_ENABLED=false`) and rotate `HANDON_BROKER_SUBMIT_TOKEN`, `BROKER_TARGET_TOKEN`, and `HANDON_JOB_KEY_HEX` / `ORCA_JOB_KEY_HEX` in the operator secret manager before any future re-enablement.
