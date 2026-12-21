import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

it("imports the acceptance baseline and seed data without historical admin identities", () => {
  const baseline = readFileSync(
    new URL("../../../../../deploy/acceptance-baseline.sql", import.meta.url),
    "utf8",
  );
  expect(baseline).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
  expect(baseline).not.toMatch(/PRAGMA\s+foreign_keys/i);

  const docs = readFileSync(
    new URL(
      "../../../../../docs/miniapp-acceptance-20261219.md",
      import.meta.url,
    ),
    "utf8",
  );
  const seedBlock = docs.match(/```sql\n([\s\S]*?)```/)?.[1];
  expect(seedBlock).toBeTruthy();
  const seed = (seedBlock ?? "")
    .replaceAll("__PHONE_A__", "13900000001")
    .replaceAll("__PHONE_B__", "13900000002")
    .replaceAll("__PHONE_H__", "13900000004");

  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(seed);
  expect(
    db.prepare("SELECT count(*) AS n FROM user WHERE role='admin'").get()?.n,
  ).toBe(0);
  expect(db.prepare("SELECT count(*) AS n FROM user").get()?.n).toBe(3);
  expect(
    db.prepare("SELECT points FROM user_info WHERE id='accept-member'").get()
      ?.points,
  ).toBe(188);
  expect(
    db
      .prepare(
        "SELECT sum(amount) AS n FROM user_membership_plans WHERE user_id='accept-member' AND plan_type='stored_value'",
      )
      .get()?.n,
  ).toBe(12300);
  expect(
    db.prepare("SELECT count(*) AS n FROM trpg_access WHERE host=1").get()?.n,
  ).toBe(1);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM trpg_registrations WHERE user_id='accept-member'",
      )
      .get()?.n,
  ).toBe(1);
  db.close();
});
