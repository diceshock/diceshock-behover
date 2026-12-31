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

it("0080 skips candidate codes that another table already uses instead of duplicating them", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  applyMigration(db, migration0079);
  db.exec(`
    INSERT INTO tables(id,name,type,scope,status,capacity,code,store_id)
    SELECT 'existing-trpg','别人已建的包间','fixed','trpg','active',6,'TRPG22',id FROM stores WHERE code='gg'
  `);

  applyMigration(db, migration0080);

  expect(
    db.prepare("SELECT code, count(*) AS n FROM tables GROUP BY code HAVING count(*)>1").all(),
  ).toEqual([]);
  expect(roomRows(db)).toHaveLength(7);
  expect(
    db.prepare("SELECT id,code FROM tables WHERE code='TRPG22'").all().map((r) => ({ ...r })),
  ).toEqual([{ id: "existing-trpg", code: "TRPG22" }]);
  expect(
    db
      .prepare(
        "SELECT s.code AS storeCode, count(*) AS n FROM tables t JOIN stores s ON s.id=t.store_id WHERE t.scope='trpg' GROUP BY s.code ORDER BY s.code",
      )
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([
    { storeCode: "gg", n: 4 },
    { storeCode: "jdk", n: 3 },
  ]);
  db.close();
});

it("0080 keeps a real same-name room with another id and tops up only the remaining rooms", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  applyMigration(db, migration0079);
  db.exec(`
    INSERT INTO tables(id,name,type,scope,status,capacity,code,store_id)
    SELECT 'real-room-1','跑团包间 1','fixed','trpg','active',6,'REAL01',id FROM stores WHERE code='gg'
  `);

  applyMigration(db, migration0080);

  const ggRooms = db
    .prepare(
      "SELECT t.id,t.name,t.code FROM tables t JOIN stores s ON s.id=t.store_id WHERE s.code='gg' AND t.scope='trpg' ORDER BY t.name",
    )
    .all()
    .map((row) => ({ ...row }));
  expect(ggRooms).toEqual([
    { id: "real-room-1", name: "跑团包间 1", code: "REAL01" },
    { id: "trpg-table-gg-2", name: "跑团包间 2", code: "TRPG22" },
    { id: "trpg-table-gg-3", name: "跑团包间 3", code: "TRPG23" },
    { id: "trpg-table-gg-4", name: "跑团包间 4", code: "TRPG24" },
  ]);
  expect(roomRows(db)).toHaveLength(7);
  db.close();
});

it("0080 aborts on an inactive, low-capacity or non-fixed existing TRPG room without adding rooms", () => {
  const cases = [
    { label: "inactive", type: "fixed", status: "inactive", capacity: 6 },
    { label: "low capacity", type: "fixed", status: "active", capacity: 4 },
    { label: "wrong type", type: "solo", status: "active", capacity: 6 },
  ];
  for (const room of cases) {
    const db = new DatabaseSync(":memory:");
    db.exec(baseline);
    applyMigration(db, migration0079);
    db.exec(`
      INSERT INTO tables(id,name,type,scope,status,capacity,code,store_id)
      SELECT 'odd-room','异常包间','${room.type}','trpg','${room.status}',${room.capacity},'ODD001',id FROM stores WHERE code='gg'
    `);

    expect(() => applyMigration(db, migration0080), room.label).toThrow(
      /existing_trpg_rooms_must_be_fixed_active_capacity_at_least_6/,
    );
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM tables t JOIN stores s ON s.id=t.store_id WHERE s.code='gg' AND t.scope='trpg'",
        )
        .get(),
      room.label,
    ).toEqual({ n: 1 });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM tables WHERE id LIKE 'trpg-table-%'")
        .get(),
    ).toEqual({ n: 0 });

    // Fixing the real room makes the migration succeed and top up to 4/3.
    db.exec(
      "UPDATE tables SET type='fixed',status='active',capacity=6 WHERE id='odd-room'",
    );
    applyMigration(db, migration0080);
    expect(roomRows(db)).toHaveLength(7);
    db.close();
  }
});

it("0080 aborts when a store already has more rooms than the confirmed count", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  applyMigration(db, migration0079);
  for (let i = 1; i <= 5; i += 1) {
    db.exec(`
      INSERT INTO tables(id,name,type,scope,status,capacity,code,store_id)
      SELECT 'extra-${i}','额外包间 ${i}','fixed','trpg','active',6,'EXT0${i}',id FROM stores WHERE code='gg'
    `);
  }

  expect(() => applyMigration(db, migration0080)).toThrow(
    /existing_trpg_rooms_exceed_confirmed_count/,
  );
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM tables t JOIN stores s ON s.id=t.store_id WHERE s.code='gg' AND t.scope='trpg'",
      )
      .get(),
  ).toEqual({ n: 5 });
  expect(
    db
      .prepare("SELECT count(*) AS n FROM tables WHERE id LIKE 'trpg-table-%'")
      .get(),
  ).toEqual({ n: 0 });
  db.close();
});
