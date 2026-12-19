import { getAuthUser } from "@hono/auth-js";
import { type Context, Hono } from "hono";
import { currentAccount } from "@/server/utils/currentUser";
import type { HonoCtxEnv } from "@/shared/types";
import { type ChatToolContext, executeConfirmedMutation } from "./tools";

const confirmMutation = new Hono<HonoCtxEnv>();

function resolveString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

async function resolveToolContext(
  c: Context<HonoCtxEnv>,
  authUser: Awaited<ReturnType<typeof getAuthUser>>,
): Promise<ChatToolContext | null> {
  // Confirm mutations against the current database role, so a demoted or
  // disabled staff member cannot keep using the old token's privileges.
  const account = await currentAccount(c.env.DB, authUser);
  const role = account?.role;
  if (!account || (role !== "admin" && role !== "staff")) return null;

  return {
    env: c.env as ChatToolContext["env"],
    identity: {
      userId: account.id,
      role,
      preferredStoreId:
        resolveString(
          (authUser?.token as Record<string, unknown> | undefined)
            ?.preferredStoreId,
        ) ?? null,
    },
  };
}

confirmMutation.post("/", async (c) => {
  const authUser = await getAuthUser(c).catch(() => null);
  const toolContext = await resolveToolContext(c, authUser);
  if (!toolContext) return c.json({ error: "Unauthorized" }, 401);

  let body: { mutationId?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const mutationId = resolveString(body.mutationId);
  if (!mutationId) {
    return c.json({ error: "Missing or invalid 'mutationId' field" }, 400);
  }

  const result = await executeConfirmedMutation({
    mutationId,
    context: toolContext,
  });
  return c.json(result.body, result.status as 200 | 400 | 403 | 404);
});

export default confirmMutation;
