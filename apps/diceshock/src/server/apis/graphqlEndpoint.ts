import { getAuthUser } from "@hono/auth-js";
import db from "@lib/db";
import type { Context } from "hono";
import type { HonoCtxEnv } from "@/shared/types";
import { miniappAccount } from "../services/miniappAuth";
import { executeGraphQL, type GraphQLContext } from "./wechat/graphql/index";
import { hasRole, type Role } from "./wechat/graphql/permissions";

const GRAPHIQL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Diceshock GraphQL Playground</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body, #root { height: 100%; }
    body { background: #0f172a; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.development.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"></script>
  <script crossorigin src="https://unpkg.com/graphiql@3/graphiql.min.js"></script>
  <link rel="stylesheet" href="https://unpkg.com/graphiql@3/graphiql.min.css">
  <script>
    const root = ReactDOM.createRoot(document.getElementById('root'));
    root.render(
      React.createElement(GraphiQL, {
        fetcher: GraphiQL.createFetcher({ url: '/graphql' }),
        defaultEditorToolsVisibility: true,
      })
    );
  </script>
</body>
</html>`;

function resolveRole(authUser: Awaited<ReturnType<typeof getAuthUser>>): Role {
  if (!authUser) return "public";
  const tokenRole = authUser.token?.role as string;
  if (tokenRole === "admin") return "admin";
  if (tokenRole === "staff") return "staff";
  if (authUser.token?.sub) return "authenticated";
  return "public";
}

function resolveUserId(
  authUser: Awaited<ReturnType<typeof getAuthUser>>,
): string | null {
  return authUser?.token?.sub || authUser?.user?.id || null;
}

function resolvePreferredStoreId(
  authUser: Awaited<ReturnType<typeof getAuthUser>>,
): string | null {
  const prefs = (authUser?.token as Record<string, unknown>)
    ?.preferredStoreId as string | undefined;
  return prefs ?? null;
}

export async function graphqlHandler(
  c: Context<HonoCtxEnv>,
): Promise<Response> {
  try {
    if (c.req.method === "GET") {
      const authUser = await getAuthUser(c).catch(() => null);
      const role = resolveRole(authUser);
      const devRole = import.meta.env.DEV
        ? (c.req.header("X-Test-Role") as Role | undefined)
        : undefined;
      if (!hasRole(devRole ?? role, "staff")) {
        return c.text("Unauthorized", 401);
      }
      return c.html(GRAPHIQL_HTML);
    }

    if (c.req.method === "POST") {
      c.header("Cache-Control", "no-store");
      const authUser = await getAuthUser(c).catch(() => null);
      const tokenVersion = (
        authUser as { token?: { authVersion?: unknown } } | null
      )?.token?.authVersion;
      const trustedAuthVersion =
        typeof tokenVersion === "number" ? tokenVersion : 0;
      let role = resolveRole(authUser);
      let userId = resolveUserId(authUser);
      let preferredStoreId = resolvePreferredStoreId(authUser);
      let authVersion: number | undefined;

      if (userId) {
        const currentUserId = userId;
        const account = await db(c.env.DB).query.users.findFirst({
          where: (u, { eq }) => eq(u.id, currentUserId),
          columns: { role: true, disabled: true, auth_version: true },
        });
        if (!account || account.disabled) {
          return c.json({ errors: [{ message: "请重新登录" }] }, 401);
        }
        role =
          account.role === "admin"
            ? "admin"
            : account.role === "staff"
              ? "staff"
              : "authenticated";
        if (trustedAuthVersion !== account.auth_version) {
          return c.json({ errors: [{ message: "请重新登录" }] }, 401);
        }
        authVersion = trustedAuthVersion;
      }

      const authorization = c.req.header("Authorization");
      if (authorization) {
        try {
          const account = await miniappAccount(c.env.DB, authorization);
          userId = account.id;
          role = "authenticated";
          preferredStoreId = null;
          authVersion = account.authVersion;
        } catch {
          return c.json(
            {
              errors: [
                { message: "请重新登录", extensions: { code: "UNAUTHORIZED" } },
              ],
            },
            401,
          );
        }
      }
      const origin = c.req.header("Origin");
      const expectedOrigin = new URL(c.env.AUTH_URL || c.req.url).origin;
      if (
        origin &&
        origin !== expectedOrigin &&
        origin !== new URL(c.req.url).origin
      ) {
        return c.json({ errors: [{ message: "请求来源无效" }] }, 403);
      }
      c.header("Cache-Control", "no-store");

      if (import.meta.env.DEV) {
        const testRole = c.req.header("X-Test-Role") as Role | undefined;
        const testUserId = c.req.header("X-Test-UserId");
        if (testRole === "staff" || testRole === "admin") {
          role = testRole;
          userId = userId ?? "e2e-test-staff-001";
          preferredStoreId = preferredStoreId ?? "store-e2e-gg";
        } else if (testRole === "customer" && testUserId) {
          role = "customer";
          userId = testUserId;
          preferredStoreId = preferredStoreId ?? "store-e2e-gg";
        }
      }
      let body: { query?: string; variables?: Record<string, unknown> };
      try {
        body = await c.req.json();
      } catch (err) {
        console.error("[graphql] invalid JSON body:", err);
        return c.json({ errors: [{ message: "Invalid JSON body" }] }, 400);
      }

      if (!body.query || typeof body.query !== "string") {
        return c.json(
          { errors: [{ message: "Missing or invalid 'query' field" }] },
          400,
        );
      }

      const operationName =
        body.query.match(/(?:mutation|query)\s+(\w+)/)?.[1] ?? "anonymous";

      const database = db(c.env.DB);

      const context: GraphQLContext = {
        db: database,
        userId,
        openId: "",
        auth: { role, userId },
        env: {
          ...c.env,
          aliyunClient: c.get("AliyunClient"),
        } as GraphQLContext["env"],
        role,
        preferredStoreId,
        authVersion,
      };

      const result = await executeGraphQL(body.query, body.variables, context);
      if (result.errors?.length) {
        console.error(
          "[graphql] errors in",
          operationName,
          ":",
          JSON.stringify(result.errors),
        );
      }
      // executeGraphQL also serves the text-based WeChat agent. The HTTP API
      // must return GraphQL error objects so Apollo can surface their messages.
      return c.json({
        ...result,
        ...(result.errors && {
          errors: result.errors.map((message) => ({ message })),
        }),
      });
    }

    return c.text("Method Not Allowed", 405);
  } catch (err) {
    console.error("[graphql] handler error:", err);
    return c.json({ errors: [{ message: "Internal server error" }] }, 500);
  }
}

export default graphqlHandler;
