import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const ROOT = new URL("../../../../../", import.meta.url);
const baseline = readFileSync(
  new URL("deploy/acceptance-baseline.sql", ROOT),
  "utf8",
);
const migration = readFileSync(
  new URL("drizzle/0079_repair_actives_and_seed_stores.sql", ROOT),
  "utf8",
);
const roomsMigration = readFileSync(
  new URL("drizzle/0080_seed_trpg_rooms.sql", ROOT),
  "utf8",
);
const SYSTEM_USER_ID = "00000000-0000-4000-a000-000000000001";

/** Wrangler splits a migration on the drizzle statement-breakpoint marker. */
function applyMigration(db: DatabaseSync, sql: string = migration) {
  for (const chunk of sql.split("--> statement-breakpoint")) {
    if (chunk.trim()) db.exec(chunk);
  }
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function seedActivesFixture(db: DatabaseSync) {
  db.exec(`
    INSERT INTO "user"(id,name,role) VALUES ('${SYSTEM_USER_ID}','sys','customer'),('u1','U1','customer'),('u2','U2','customer');
    INSERT INTO user_info(id,uid,nickname) VALUES ('${SYSTEM_USER_ID}','sys','sys'),('u1','u1','U1'),('u2','u2','U2');
    INSERT INTO actives(id,creator_id,title,date,time,max_players,is_game,is_system_recommended,create_at,update_at,game_kind)
      VALUES
        ('rec-1','${SYSTEM_USER_ID}','[推荐] 周五聚会局','2026-12-30','19:00',4,1,1,1,1,'board'),
        ('rec-renamed','${SYSTEM_USER_ID}','周五桌游夜（改过名）','2026-12-30','19:00',4,1,1,1,1,'board'),
        ('norm-1','u1','普通约局','2026-12-30','19:00',4,1,0,1,1,'board'),
        ('norm-2','${SYSTEM_USER_ID}','管理员的普通局','2026-12-30','19:00',4,1,0,1,1,'board'),
        ('lookalike','${SYSTEM_USER_ID}','[推荐] 周末','2026-12-30','19:00',4,1,0,1,1,'board');
    INSERT INTO active_registrations(id,active_id,user_id,is_watching,create_at)
      VALUES ('reg-1','rec-1','u2',0,1),('reg-2','norm-1','u2',0,1);
    INSERT INTO preference_push_log(id,user_id,active_id,push_type,push_date,sent_at)
      VALUES
        ('push-1','u2','rec-1','pref','2026-12-28',1),
        ('push-2','u2','norm-1','pref','2026-12-28',1),
        ('push-3','u2',NULL,'pref','2026-12-28',1);
  `);
}

function storeRows(db: DatabaseSync) {
  return db
    .prepare("SELECT id,code,name FROM stores ORDER BY code")
    .all()
    .map((row) => ({ ...row }));
}

function assertActivesRestored(
  db: DatabaseSync,
  flags: Record<string, number>,
) {
  expect(
    db
      .prepare("SELECT id,is_system_recommended FROM actives ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual(
    Object.entries(flags)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, flag]) => ({ id, is_system_recommended: flag })),
  );
  expect(
    db
      .prepare("SELECT id,active_id FROM preference_push_log ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([
    { id: "push-1", active_id: "rec-1" },
    { id: "push-2", active_id: "norm-1" },
    { id: "push-3", active_id: null },
  ]);
  expect(
    db
      .prepare("SELECT id,active_id FROM active_registrations ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([
    { id: "reg-1", active_id: "rec-1" },
    { id: "reg-2", active_id: "norm-1" },
  ]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(columns(db, "actives")).toContain("is_system_recommended");
  expect(
    db
      .prepare(
        "SELECT group_concat(name, ',') AS names FROM (SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('actives','active_registrations') AND name NOT LIKE 'sqlite_%' ORDER BY name)",
      )
      .get(),
  ).toEqual({
    names: "idx_active_registrations_user,idx_actives_date_time,idx_actives_store_id,uq_active_registrations_active_user",
  });
}

it("0079 is mirrored in post-baseline for acceptance snapshots", () => {
  const mirrored = readFileSync(
    new URL(
      "drizzle-post-baseline/0079_repair_actives_and_seed_stores.sql",
      ROOT,
    ),
    "utf8",
  );
  expect(mirrored).toBe(migration);
});

it("0079 keeps the original is_system_recommended value for renamed recommendations and manager look-alike titles when the column exists", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  seedActivesFixture(db);
  expect(columns(db, "actives")).toContain("is_system_recommended");

  applyMigration(db);

  assertActivesRestored(db, {
    "rec-1": 1,
    "rec-renamed": 1,
    "norm-1": 0,
    "norm-2": 0,
    lookalike: 0,
  });
  applyMigration(db);
  assertActivesRestored(db, {
    "rec-1": 1,
    "rec-renamed": 1,
    "norm-1": 0,
    "norm-2": 0,
    lookalike: 0,
  });
  db.close();
});

it("0079 falls back to the cron rule only when the original column is missing, and can be re-applied", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(baseline);
  seedActivesFixture(db);
  // Production drift: the column is gone even though d1_migrations lists 0044.
  db.exec("ALTER TABLE actives DROP COLUMN is_system_recommended");
  db.exec("DELETE FROM stores");
  expect(columns(db, "actives")).not.toContain("is_system_recommended");

  applyMigration(db);

  // Column-missing fallback: creator+title rule decides. A renamed
  // recommendation loses its flag and the look-alike title is flagged;
  // environments that still have the column (test above) preserve both.
  assertActivesRestored(db, {
    "rec-1": 1,
    "rec-renamed": 0,
    "norm-1": 0,
    "norm-2": 0,
    lookalike: 1,
  });
  expect(storeRows(db)).toEqual([
    { id: "store_001", code: "gg", name: "光谷天地店" },
    { id: "store_002", code: "jdk", name: "街道口店" },
  ]);
  // A second run must not lose the restored state or duplicate rows.
  applyMigration(db);
  assertActivesRestored(db, {
    "rec-1": 1,
    "rec-renamed": 0,
    "norm-1": 0,
    "norm-2": 0,
    lookalike: 1,
  });
  expect(storeRows(db)).toHaveLength(2);
  expect(db.prepare("SELECT count(*) AS n FROM actives").get()).toEqual({
    n: 5,
  });
  db.close();
});

it("0079 keeps a same-code store with another id and only seeds the missing store", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(
    "INSERT INTO stores(id,code,name,is_active) VALUES ('preview-store-1','gg','光谷天地店',1)",
  );

  applyMigration(db);

  expect(storeRows(db)).toEqual([
    { id: "preview-store-1", code: "gg", name: "光谷天地店" },
    { id: "store_002", code: "jdk", name: "街道口店" },
  ]);
  db.close();
});

it("0079 generates a fresh id when store_001 belongs to another code, then 0080 links all four rooms correctly", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(
    "INSERT INTO stores(id,code,name,is_active) VALUES ('store_001','occupied','被占用的门店',1)",
  );

  applyMigration(db);

  const stores = storeRows(db);
  expect(stores.find((store) => store.code === "occupied")).toMatchObject({
    id: "store_001",
  });
  const gg = stores.find((store) => store.code === "gg");
  expect(gg).toBeTruthy();
  expect(gg?.id).not.toBe("store_001");
  expect(stores.find((store) => store.code === "jdk")?.id).toBe("store_002");

  applyMigration(db, roomsMigration);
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

it("0079 recreates missing 0044 tables before backing up push links", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec("DROP TABLE preference_push_log");
  db.exec("DROP TABLE user_preferences");

  applyMigration(db);

  expect(columns(db, "preference_push_log")).toContain("active_id");
  expect(columns(db, "user_preferences")).toContain("user_id");
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('idx_push_log_user_date','idx_user_preferences_user_id')",
      )
      .get(),
  ).toEqual({ n: 2 });
  db.close();
});
