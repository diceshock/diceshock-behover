import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const ROOT = new URL("../../../../../", import.meta.url);
const baseline = readFileSync(
  new URL("deploy/acceptance-baseline.sql", ROOT),
  "utf8",
);
const migration0079 = readFileSync(
  new URL("drizzle/0079_repair_actives_and_seed_stores.sql", ROOT),
  "utf8",
);
const migration0080 = readFileSync(
  new URL("drizzle/0080_seed_trpg_rooms.sql", ROOT),
  "utf8",
);

function applyMigration(db: DatabaseSync, migration: string) {
  for (const chunk of migration.split("--> statement-breakpoint")) {
    if (chunk.trim()) db.exec(chunk);
  }
}

function roomRows(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT s.code AS storeCode, t.name, t.type, t.scope, t.status, t.capacity FROM tables t JOIN stores s ON s.id=t.store_id ORDER BY s.code, t.id",
    )
    .all()
    .map((row) => ({ ...row }));
}

it("0080 is mirrored in post-baseline for acceptance snapshots", () => {
  const mirrored = readFileSync(
    new URL("drizzle-post-baseline/0080_seed_trpg_rooms.sql", ROOT),
    "utf8",
  );
  expect(mirrored).toBe(migration0080);
});

it("0080 seeds four 光谷天地店 rooms and three 街道口店 rooms after 0079", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(baseline);
  applyMigration(db, migration0079);
  applyMigration(db, migration0080);

  const rooms = roomRows(db);
  expect(rooms).toHaveLength(7);
  expect(rooms.filter((r) => r.storeCode === "gg")).toHaveLength(4);
  expect(rooms.filter((r) => r.storeCode === "jdk")).toHaveLength(3);
  expect(rooms.filter((r) => r.storeCode === "gg").map((r) => r.name)).toEqual([
    "跑团包间 1",
    "跑团包间 2",
    "跑团包间 3",
    "跑团包间 4",
  ]);
  expect(
    rooms.filter((r) => r.storeCode === "jdk").map((r) => r.name),
  ).toEqual(["跑团包间 1", "跑团包间 2", "跑团包间 3"]);
  for (const room of rooms) {
    expect(room.type).toBe("fixed");
    expect(room.scope).toBe("trpg");
    expect(room.status).toBe("active");
    expect(room.capacity).toBe(6);
  }
  expect(
    db
      .prepare(
        "SELECT count(DISTINCT code) AS n FROM tables WHERE id LIKE 'trpg-table-%'",
      )
      .get(),
  ).toEqual({ n: 7 });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  // Re-running the migration must not duplicate rooms.
  applyMigration(db, migration0080);
  expect(roomRows(db)).toHaveLength(7);
  db.close();
});

it("0080 resolves the store by code so preview store ids are used when they differ", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(
    "INSERT INTO stores(id,code,name,is_active) VALUES ('preview-store-1','gg','光谷天地店',1),('preview-store-2','jdk','街道口店',1)",
  );
  applyMigration(db, migration0080);

  const rooms = db
    .prepare("SELECT store_id, count(*) AS n FROM tables GROUP BY store_id")
    .all()
    .map((row) => ({ ...row }));
  expect(rooms).toEqual([
    { store_id: "preview-store-1", n: 4 },
    { store_id: "preview-store-2", n: 3 },
  ]);
  db.close();
});
