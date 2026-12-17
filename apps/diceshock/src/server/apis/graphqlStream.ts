import { getAuthUser } from "@hono/auth-js";
import {
  type ArgumentNode,
  type DocumentNode,
  type FieldNode,
  Kind,
  parse,
  valueFromASTUntyped,
} from "graphql";
import type { Context } from "hono";
import type { HonoCtxEnv } from "@/shared/types";
import type { PubSubDO } from "../durableObjects/PubSubDO";
import { currentAccount } from "../utils/currentUser";

type SubscriptionArgs = Record<string, unknown>;
type EnvWithPubSub = Cloudflare.Env & {
  PUBSUB: DurableObjectNamespace<PubSubDO>;
};

function parseVariables(value: string | null): Record<string, unknown> {
  if (!value) return {};
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Variables must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function getFirstSubscriptionField(document: DocumentNode): FieldNode {
  const operation = document.definitions.find(
    (definition) =>
      definition.kind === Kind.OPERATION_DEFINITION &&
      definition.operation === "subscription",
  );

  if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected a subscription operation");
  }

  const selection = operation.selectionSet.selections[0];
  if (!selection || selection.kind !== Kind.FIELD) {
    throw new Error("Expected a subscription field selection");
  }

  return selection;
}

function getArgumentValue(args: SubscriptionArgs, names: string[]): string {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  throw new Error(`Missing argument: ${names.join(" or ")}`);
}

function tryGetArgumentValue(
  args: SubscriptionArgs,
  names: string[],
): string | null {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function readArgs(
  argumentNodes: readonly ArgumentNode[] | undefined,
  variables: Record<string, unknown>,
): SubscriptionArgs {
  const args: SubscriptionArgs = {};
  for (const arg of argumentNodes ?? []) {
    args[arg.name.value] = valueFromASTUntyped(arg.value, variables);
  }
  return args;
}

function channelForSubscription(
  field: FieldNode,
  variables: Record<string, unknown>,
): string {
  const args = readArgs(field.arguments, variables);

  switch (field.name.value) {
    case "seatUpdated":
      return `seat:${getArgumentValue(args, ["code", "tableCode"])}`;
    case "activeParticipantsChanged":
      return `active:${getArgumentValue(args, ["activeId"])}`;
    case "notificationReceived":
      return `user:${getArgumentValue(args, ["userId"])}`;
    case "leaderboardUpdated":
      return `leaderboard:${getArgumentValue(args, ["category"])}`;
    case "orderStatusChanged": {
      const oid = tryGetArgumentValue(args, ["orderId"]);
      if (oid) return `order:${oid}`;
      const tid = tryGetArgumentValue(args, ["tableId"]);
      if (tid) return `order-table:${tid}`;
      const sid = tryGetArgumentValue(args, ["storeId"]);
      if (sid) return `order-store:${sid}`;
      return "order:all";
    }
    default:
      throw new Error(`Unsupported subscription field: ${field.name.value}`);
  }
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Content-Type", "text/event-stream");
  headers.set("Cache-Control", "no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Channel authorization shared with the normal Subscription resolvers.
 * Policy: staff is currently a global role (the normal resolver uses
 * requireStaff and permits order:all). This enforces that role plus
 * consistency of any order/table/store arguments, not per-store grants.
 * Roles are re-read at connection time; the SSE connection is additionally
 * capped (below) so role changes are re-evaluated on reconnect.
 */
export async function authorizeSubscriptionChannel(
  DB: D1Database,
  account: { id: string; role: string },
  fieldName: string,
  args: SubscriptionArgs,
): Promise<boolean> {
  if (fieldName === "notificationReceived") {
    return String(args.userId) === account.id;
  }
  if (fieldName !== "orderStatusChanged") return true;
  if (account.role !== "admin" && account.role !== "staff") return false;

  const orderId = tryGetArgumentValue(args, ["orderId"]);
  const tableId = tryGetArgumentValue(args, ["tableId"]);
  const storeId = tryGetArgumentValue(args, ["storeId"]);
  if (orderId) {
    const row = await DB.prepare(
      `SELECT o.table_id AS tableId, t.store_id AS storeId
       FROM table_occupancy o JOIN tables t ON t.id = o.table_id
       WHERE o.id = ?`,
    )
      .bind(orderId)
      .first<{ tableId: string; storeId: string }>();
    if (!row) return false;
    if (tableId && tableId !== row.tableId) return false;
    if (storeId && storeId !== row.storeId) return false;
    return true;
  }
  if (tableId) {
    const row = await DB.prepare(
      "SELECT store_id AS storeId FROM tables WHERE id = ?",
    )
      .bind(tableId)
      .first<{ storeId: string }>();
    if (!row) return false;
    if (storeId && storeId !== row.storeId) return false;
  }
  return true;
}

// SSE connections are intentionally short-lived: the client reconnects and
// re-runs authorization, so a demotion/ban takes effect within this window.
const MAX_SSE_CONNECTION_MS = 5 * 60 * 1000;

function withConnectionLifetime(response: Response): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const timer = setTimeout(() => {
        controller.close();
        void reader.cancel().catch(() => {});
      }, MAX_SSE_CONNECTION_MS);
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
      } catch {
        // Client disconnected or the lifetime timer closed the stream.
      } finally {
        clearTimeout(timer);
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }
    },
    cancel() {
      void reader.cancel().catch(() => {});
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export async function graphqlStreamHandler(
  c: Context<HonoCtxEnv>,
): Promise<Response> {
  const authUser = await getAuthUser(c);
  // Re-read the role from the database so a demotion/ban applies immediately.
  const account = await currentAccount(c.env.DB, authUser);
  if (!account) {
    return c.text("Unauthorized", 401, {
      "Access-Control-Allow-Origin": "*",
    });
  }

  const query = c.req.query("query");
  if (!query) {
    return c.json({ errors: ["Missing query parameter"] }, 400, {
      "Access-Control-Allow-Origin": "*",
    });
  }

  let channel: string;
  let fieldName: string;
  let args: SubscriptionArgs;
  try {
    const variables = parseVariables(c.req.query("variables") ?? null);
    const document = parse(query);
    const field = getFirstSubscriptionField(document);
    fieldName = field.name.value;
    args = readArgs(field.arguments, variables);
    channel = channelForSubscription(field, variables);
  } catch (error) {
    return c.json(
      {
        errors: [
          error instanceof Error ? error.message : "Invalid subscription",
        ],
      },
      400,
      { "Access-Control-Allow-Origin": "*" },
    );
  }

  if (
    !(await authorizeSubscriptionChannel(c.env.DB, account, fieldName, args))
  ) {
    return c.json({ errors: ["Forbidden subscription channel"] }, 403, {
      "Access-Control-Allow-Origin": "*",
    });
  }

  const env = c.env as EnvWithPubSub;
  const id = env.PUBSUB.idFromName(channel);
  const stub = env.PUBSUB.get(id);
  const response = await stub.fetch("https://internal/subscribe");
  return withCors(withConnectionLifetime(response));
}

export default graphqlStreamHandler;
