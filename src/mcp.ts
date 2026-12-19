import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HANDON_TASK_CLASSES } from "./config.js";
import type { HandOnFacade } from "./handon.js";
import { RouterFacade } from "./router.js";

type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

const nonEmptyString = z.string().trim().min(1);
const positiveInt = z.number().int().positive();
const safeIdString = z.string().trim().regex(/^[A-Za-z0-9_.:/-]{1,160}$/);
const sha40String = z.string().trim().regex(/^[0-9a-f]{40}$/);
const idempotencyKeyString = z.string().trim().regex(/^[A-Za-z0-9_.:-]{8,120}$/);
const handOnJobIdString = z.string().trim().regex(/^handon-[0-9a-f]{12}-[0-9a-f]{20}$/);
const handOnTaskClassSchema = z.enum(HANDON_TASK_CLASSES);

function asToolResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ success: true, data: value }, null, 2),
      },
    ],
  };
}

function asToolError(error: unknown) {
  const err = error as Error & { status?: number; code?: string };
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: false,
            error: {
              name: err?.name ?? "Error",
              code: err?.code,
              message: err?.message ?? String(error),
              status: err?.status,
            },
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function createMcpServer(
  facade: RouterFacade,
  handOn: HandOnFacade | null = null,
): McpServer {
  const server = new McpServer({
    name: "github-agent-router-mcp",
    version: "0.1.0",
  });

  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
    annotations: ToolAnnotations,
  ): void => {
    const wrapped = async (args: unknown) => {
      try {
        return asToolResult(await handler(args as z.infer<z.ZodObject<S>>));
      } catch (error) {
        return asToolError(error);
      }
    };
    server.registerTool(
      name,
      { description, inputSchema, annotations },
      wrapped as never,
    );
  };

  const readOnly: ToolAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  const writeIdempotent: ToolAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  const writeNonIdempotent: ToolAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  };

  tool(
    "router_delegate",
    "Create a new focused GitHub issue and signal it to github-agent-router by adding jules:run. Use for new coding work. The MCP server never calls Jules directly. If issue creation succeeds but label routing fails, the response contains a recovery instruction; do not blindly retry delegate.",
    {
      repository: nonEmptyString.describe("Allowlisted owner/repo target"),
      title: nonEmptyString.max(120).describe("Focused GitHub issue title"),
      instructions: nonEmptyString.describe("Complete implementation instructions for the routed Jules task"),
    },
    async (args) => facade.delegate(args),
    writeNonIdempotent,
  );

  tool(
    "router_route_existing",
    "Signal an existing open GitHub issue or pull request to github-agent-router by adding jules:run. Repeated calls are safe: an already routed/signaled item is returned without toggling labels or creating duplicate work.",
    {
      repository: nonEmptyString.describe("Allowlisted owner/repo target"),
      number: positiveInt.describe("Existing GitHub issue or pull request number"),
    },
    async (args) => facade.routeExisting(args),
    writeIdempotent,
  );

  tool(
    "router_continue",
    "Continue already-routed work by posting a /jules follow-up comment on the source issue or pull request. github-agent-router decides whether the existing sticky Jules session can receive the message or a new permitted sticky verification round is required.",
    {
      repository: nonEmptyString.describe("Allowlisted owner/repo target"),
      number: positiveInt.describe("Routed GitHub issue or pull request number"),
      instruction: nonEmptyString.describe("New evidence, correction, or follow-up instruction for Jules"),
    },
    async (args) => facade.continue(args),
    writeNonIdempotent,
  );

  tool(
    "router_status",
    "Read the target repository harness readiness plus the GitHub item labels and a sanitized view of the latest github-agent-router state. Router HMAC signatures, operation IDs, and event history are never returned.",
    {
      repository: nonEmptyString.describe("Allowlisted owner/repo target"),
      number: positiveInt.describe("GitHub issue or pull request number"),
    },
    async (args) => facade.status(args),
    readOnly,
  );

  if (handOn) {
    const strictTool = <S extends z.ZodRawShape>(
      name: string,
      description: string,
      shape: S,
      handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
      annotations: ToolAnnotations,
    ): void => {
      const schema = z.strictObject(shape);
      const wrapped = async (args: unknown) => {
        try {
          return asToolResult(await handler(args as z.infer<z.ZodObject<S>>));
        } catch (error) {
          return asToolError(error);
        }
      };
      server.registerTool(
        name,
        { description, inputSchema: schema, annotations },
        wrapped as never,
      );
    };

    strictTool(
      "handon_plan",
      "Read-only HandOn/Orca preflight: validate allowlisted repository, target, task class, and open GitHub issue, resolve the current default-branch base SHA, check Jules-lane mutual exclusion and fresh target capability inventory, and preview the eligible non-paid Orca route without signing or launching.",
      {
        repository: nonEmptyString.describe("HandOn-allowlisted owner/repo target"),
        issue: positiveInt.describe("Existing open GitHub issue number (not a pull request)"),
        target: safeIdString.describe("Operator-allowlisted HandOn workstation target ID"),
        taskClass: handOnTaskClassSchema.describe(
          "Allowlisted HandOn task class (audit, docs, implementation, security, or device)",
        ),
        ttlSeconds: z
          .number()
          .int()
          .min(60)
          .max(86400)
          .optional()
          .describe("Optional job expiration TTL in seconds within operator limits"),
      },
      async (args) => handOn.plan(args),
      readOnly,
    );

    strictTool(
      "handon_submit",
      "Submit an authenticated, pinned HandOn/Orca job for an existing open GitHub issue via the canonical coordinator and broker using a stable caller idempotency key. Returns jobId and broker state only. Re-verifies exact baseSha, open issue state, fresh target inventory, and Jules-lane mutual exclusion; reconciles identical retries and rejects conflicting payloads.",
      {
        repository: nonEmptyString.describe("HandOn-allowlisted owner/repo target"),
        issue: positiveInt.describe("Existing open GitHub issue number (not a pull request)"),
        baseSha: sha40String.describe("40-character lowercase hex base SHA reviewed in handon_plan"),
        target: safeIdString.describe("Operator-allowlisted HandOn workstation target ID"),
        taskClass: handOnTaskClassSchema.describe(
          "Allowlisted HandOn task class (audit, docs, implementation, security, or device)",
        ),
        idempotencyKey: idempotencyKeyString.describe(
          "Stable caller-supplied idempotency key (8-120 chars from [A-Za-z0-9_.:-])",
        ),
        expiresAt: positiveInt
          .optional()
          .describe("Optional Unix timestamp (seconds) from handon_plan proposedExpiresAt"),
      },
      async (args) => handOn.submit(args),
      writeIdempotent,
    );

    strictTool(
      "handon_status",
      "Read-only, repository-scoped sanitized HandOn/Orca job status from the broker. Distinguishes worker completion from Git Fleet verification and merge/promotion authority. Secrets, signatures, raw receipts, and private paths are never returned.",
      {
        repository: nonEmptyString.describe("HandOn-allowlisted owner/repo target"),
        jobId: handOnJobIdString.describe("Repository-scoped HandOn job ID returned by handon_submit"),
      },
      async (args) => handOn.status(args),
      readOnly,
    );
  }

  return server;
}
