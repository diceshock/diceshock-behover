import { Hono } from "hono";
import { afterEach, beforeEach, expect, it } from "vitest";
import { oauthCallbackSessionGuard } from "@/server/middlewares/auth";
import {
  processOAuthCleanupCursor,
  processPendingOAuthCleanups,
} from "@/server/services/oauthCleanup";
import { createDatabase } from "../trpg/database";

let fixture: ReturnType<typeof createDatabase>;
beforeEach(() => {
  fixture = createDatabase();
});
afterEach(() => fixture.sqlite.close());

function addJob(
  id: string,
  fields: { accountToken?: string; claimToken?: string; userId?: string },
) {
  fixture.sqlite
    .prepare(
      `INSERT INTO oauth_cleanup_jobs(
        id, account_write_token, account_user_id, account_provider,
        account_provider_id, claim_write_token, claim_unionid, claim_user_id,
        created_user_id, created_at, attempts
      ) VALUES (?,?,?,?,?,?,?,?,?,?,0)`,
    )
    .run(
      id,
      fields.accountToken ?? null,
      fields.accountToken ? "p1" : null,
      fields.accountToken ? "wechat-open" : null,
      fields.accountToken ? "openid-1" : null,
      fields.claimToken ?? null,
      fields.claimToken ? "union-1" : null,
      fields.claimToken ? "p1" : null,
      fields.userId ?? null,
      Date.now(),
    );
}

it("guard attempts a job at most once per request and retries next request", async () => {
  fixture.sqlite.exec(
    `INSERT INTO "user"(id,name,role) VALUES ('cleanup-u','Cleanup','customer');`,
  );
  addJob("guard-job", { userId: "cleanup-u" });
  const original = fixture.d1 as unknown as {
    prepare: (q: string) => {
      run: () => Promise<unknown>;
      bind: (...args: unknown[]) => { run: () => Promise<unknown> };
    };
    batch: (statements: unknown[]) => Promise<unknown[]>;
  };
  let batches = 0;
  let bookkeeping = 0;
  const db = {
    prepare(query: string) {
      const stmt = original.prepare(query);
      if (query.includes("SET attempts = attempts + 1")) {
        const fail = async () => {
          bookkeeping++;
          throw new Error("bookkeeping unavailable");
        };
        stmt.run = fail;
        const originalBind = stmt.bind.bind(stmt);
        stmt.bind = (...args: unknown[]) => {
          const bound = originalBind(...args);
          bound.run = fail;
          return bound;
        };
      }
      return stmt;
    },
    batch(statements: unknown[]) {
      batches++;
      if (batches === 1) throw new Error("cleanup batch unavailable");
      return original.batch(statements);
    },
  } as unknown as D1Database;
  const app = new Hono();
  app.use("/api/auth/*", oauthCallbackSessionGuard);
  app.get("/api/auth/ok", (c) => c.text("ok"));
  const first = await app.request("http://localhost/api/auth/ok", {}, {
    DB: db,
  } as never);
  expect(first.status).toBe(200);
  expect(batches).toBe(1);
  expect(bookkeeping).toBe(1);
  expect(
    fixture.sqlite
      .prepare(
        "SELECT attempts FROM oauth_cleanup_jobs WHERE id='guard-job'",
      )
      .get()?.attempts,
  ).toBe(0);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM \"user\" WHERE id='cleanup-u'")
      .get()?.n,
  ).toBe(1);
  const second = await app.request("http://localhost/api/auth/ok", {}, {
    DB: fixture.d1,
  } as never);
  expect(second.status).toBe(200);
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(0);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM \"user\" WHERE id='cleanup-u'")
      .get()?.n,
  ).toBe(0);
});

it("deletes only the exact token row and removes the job", async () => {
  fixture.sqlite.exec(
    `INSERT INTO account(userId,type,provider,providerAccountId,write_token)
       VALUES ('p1','oauth','wechat-open','openid-1','tok-new');
     INSERT INTO wechat_unionid_claims(unionid,user_id,updated_at,write_token)
       VALUES ('union-1','p1',0,'claim-new');`,
  );
  addJob("old-account", { accountToken: "tok-old", userId: "p1" });
  await processPendingOAuthCleanups(fixture.d1);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM account WHERE write_token='tok-new'")
      .get()?.n,
  ).toBe(1);
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(0);

  addJob("new-account", { accountToken: "tok-new", userId: "p1" });
  await processPendingOAuthCleanups(fixture.d1);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM account WHERE write_token='tok-new'")
      .get()?.n,
  ).toBe(0);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM wechat_unionid_claims WHERE unionid='union-1'")
      .get()?.n,
  ).toBe(1);
});

it("cursor skips jobs already attempted in the same request", async () => {
  addJob("same-request", { userId: "cleanup-u" });
  await processOAuthCleanupCursor(
    fixture.d1,
    2,
    new Set(["same-request"]),
  );
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(1);
  await processOAuthCleanupCursor(fixture.d1, 2, new Set());
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(0);
});

it("cursor skips jobs whose backoff has not elapsed", async () => {
  addJob("future-retry", { userId: "cleanup-u" });
  fixture.sqlite.exec(
    "UPDATE oauth_cleanup_jobs SET next_attempt_at = 9999999999999 WHERE id='future-retry'",
  );
  await processOAuthCleanupCursor(fixture.d1, 2);
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(1);
  fixture.sqlite.exec(
    "UPDATE oauth_cleanup_jobs SET next_attempt_at = 0 WHERE id='future-retry'",
  );
  await processOAuthCleanupCursor(fixture.d1, 2);
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(0);
});

it("cursor inspection advances past jobs in stable batches", async () => {
  addJob("cursor-1", { userId: "cleanup-u" });
  addJob("cursor-2", { userId: "cleanup-u" });
  addJob("cursor-3", { userId: "cleanup-u" });
  await processOAuthCleanupCursor(fixture.d1, 2);
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(1);
  await processOAuthCleanupCursor(fixture.d1, 2);
  expect(
    fixture.sqlite.prepare("SELECT count(*) AS n FROM oauth_cleanup_jobs").get()
      ?.n,
  ).toBe(0);
});

it("keeps a user that gained a profile before recovery ran", async () => {
  fixture.sqlite.exec(
    `INSERT INTO "user"(id,name,role) VALUES ('cleanup-u','Cleanup','customer');
     INSERT INTO user_info(id,uid,nickname,phone,points)
       VALUES ('cleanup-u','cleanup-u','Cleanup','13800000000',0);`,
  );
  addJob("orphan-check", { userId: "cleanup-u" });
  await processPendingOAuthCleanups(fixture.d1);
  expect(
    fixture.sqlite
      .prepare("SELECT count(*) AS n FROM user WHERE id='cleanup-u'")
      .get()?.n,
  ).toBe(1);
});
