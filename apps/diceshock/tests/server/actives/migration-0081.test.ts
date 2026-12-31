import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const ROOT = new URL("../../../../../", import.meta.url);
const baseline = readFileSync(
  new URL("deploy/acceptance-baseline.sql", ROOT),
  "utf8",
);
const migration = readFileSync(
  new URL("drizzle/0081_store_inventory_mode.sql", ROOT),
  "utf8",
);

function applyMigration(db: DatabaseSync) {
  for (const chunk of migration.split("--> statement-breakpoint")) {
    if (chunk.trim()) db.exec(chunk);
  }
}

it("0081 is mirrored in post-baseline for acceptance snapshots", () => {
  const mirrored = readFileSync(
    new URL("drizzle-post-baseline/0081_store_inventory_mode.sql", ROOT),
    "utf8",
  );
  expect(mirrored).toBe(migration);
});

it("0081 defaults new stores to shared and initialises stores with inventory rows to managed", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(`
    INSERT INTO stores(id,code,name,is_active) VALUES ('s1','s1','有库存店',1),('s2','s2','无库存店',1);
    INSERT INTO board_games_table(id,sch_name,eng_name) VALUES ('g1','桌游','Game');
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status,created_at)
      VALUES ('inv-1','s1','g1',2,'available',1);
  `);
  expect(
    (db.prepare("PRAGMA table_info('stores')").all() as { name: string }[]).map(
      (row) => row.name,
    ),
  ).not.toContain("inventory_mode");

  applyMigration(db);

  expect(
    db
      .prepare("SELECT id,inventory_mode FROM stores ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([
    { id: "s1", inventory_mode: "managed" },
    { id: "s2", inventory_mode: "shared" },
  ]);
  const insert = db.prepare(
    "INSERT INTO stores(id,code,name,is_active) VALUES ('s3','s3','新店',1)",
  );
  expect(() => insert.run()).not.toThrow();
  expect(
    db.prepare("SELECT inventory_mode FROM stores WHERE id='s3'").get(),
  ).toEqual({ inventory_mode: "shared" });
  expect(() =>
    db
      .prepare("UPDATE stores SET inventory_mode='bogus' WHERE id='s3'")
      .run(),
  ).toThrow();
  db.close();
});
