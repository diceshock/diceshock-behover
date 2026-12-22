import { afterEach, beforeEach, expect, it } from "vitest";
import {
  executeGraphQL,
  type GraphQLContext,
} from "@/server/apis/wechat/graphql";
import {
  ProfileDocument,
  type ProfileQuery,
} from "../../../../miniapp/src/graphql/__generated__/operations";
import { createDatabase } from "./database";

let fixture: ReturnType<typeof createDatabase>;
beforeEach(() => {
  fixture = createDatabase();
});
afterEach(() => fixture.sqlite.close());

async function loadProfile(userId: string) {
  const ctx = {
    db: fixture.db,
    userId,
    openId: "",
    auth: { role: "authenticated", userId },
    role: "authenticated",
    preferredStoreId: null,
    env: { DB: fixture.d1 },
  } as GraphQLContext;
  const result = await executeGraphQL(ProfileDocument.toString(), {}, ctx);
  expect(result.errors).toBeUndefined();
  return (result.data as ProfileQuery).trpgProfile;
}

it("returns each authenticated member's own points and stored-value balance", async () => {
  const { sqlite } = fixture;
  const insertPlan = sqlite.prepare(
    "INSERT INTO user_membership_plans(id,user_id,plan_type,amount,points,start_date) VALUES (?,?,?,?,?,?)",
  );
  sqlite.prepare("UPDATE user_info SET points=188 WHERE id='p1'").run();
  sqlite.prepare("UPDATE user_info SET points=66 WHERE id='p2'").run();

  // Plan ids intentionally differ from user ids.
  insertPlan.run("plan-credit-member", "p1", "stored_value", 15000, null, 0);
  insertPlan.run("plan-debit-member-1", "p1", "stored_value", -2500, null, 0);
  insertPlan.run("plan-debit-member-2", "p1", "stored_value", -200, null, 0);
  insertPlan.run("plan-monthly-member", "p1", "monthly", 99999, 0, 0);
  insertPlan.run("plan-credit-other", "p2", "stored_value", 2000, null, 0);
  insertPlan.run("plan-debit-other", "p2", "stored_value", -1500, null, 0);
  insertPlan.run("plan-yearly-other", "p2", "yearly", 88888, 0, 0);

  expect(await loadProfile("p1")).toMatchObject({
    id: "p1",
    points: 188,
    balanceCents: 12300,
  });
  expect(await loadProfile("p2")).toMatchObject({
    id: "p2",
    points: 66,
    balanceCents: 500,
  });
  expect(await loadProfile("outsider")).toMatchObject({
    id: "outsider",
    points: 0,
    balanceCents: 0,
  });
  expect((await loadProfile("p1")).balanceCents).toBe(12300);
  expect(
    sqlite
      .prepare(
        "SELECT count(*) AS n FROM user_membership_plans WHERE id = user_id",
      )
      .get(),
  ).toEqual({ n: 0 });
});
