import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const ROOT = new URL("../../../../../", import.meta.url);
const baseline = readFileSync(new URL("deploy/acceptance-baseline.sql", ROOT), "utf8");
const migration = readFileSync(
  new URL("drizzle/0079_repair_actives_and_seed_stores.sql", ROOT),
  "utf8",
);

/** Wrangler splits a migration on the drizzle statement-breakpoint marker. */
function applyMigration(db: DatabaseSync) {
  for (const chunk of migration.split("--> statement-breakpoint")) {
    if (chunk.trim()) db.exec(chunk);
  }
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function seedUserAndActive(db: DatabaseSync) {
  db.exec(`
    INSERT INTO "user"(id,name,role) VALUES ('mig-user','改约玩家','customer');
    INSERT INTO user_info(id,uid,nickname) VALUES ('mig-user','mig-user','改约玩家');
    INSERT INTO actives(id,creator_id,title,date,time,max_players,game_kind,format)
      VALUES ('mig-active','mig-user','迁移保留的约局','2026-12-30','19:00',4,'mahjong','半庄');
    INSERT INTO active_registrations(id,active_id,user_id,is_watching,create_at)
      VALUES ('mig-reg','mig-active','mig-user',0,1);
  `);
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

it("0079 repairs a production-like schema whose actives table lost is_system_recommended and has no stores", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(baseline);
  // Production drift: the column is gone even though d1_migrations lists 0044.
  db.exec("ALTER TABLE actives DROP COLUMN is_system_recommended");
  db.exec("DELETE FROM stores");
  seedUserAndActive(db);
  expect(columns(db, "actives")).not.toContain("is_system_recommended");

  applyMigration(db);

  expect(columns(db, "actives")).toContain("is_system_recommended");
  expect(
    db
      .prepare(
        "SELECT id,title,game_kind,format,is_system_recommended FROM actives WHERE id='mig-active'",
      )
      .get(),
  ).toEqual({
    id: "mig-active",
    title: "迁移保留的约局",
    game_kind: "mahjong",
    format: "半庄",
    is_system_recommended: 0,
  });
  expect(
    db.prepare("SELECT id,active_id FROM active_registrations").all(),
  ).toEqual([{ id: "mig-reg", active_id: "mig-active" }]);
  expect(
    db
      .prepare(
        "SELECT group_concat(name, ',') AS names FROM (SELECT name FROM pragma_table_info('active_registrations'))",
      )
      .get(),
  ).toEqual({
    names: "id,active_id,user_id,is_watching,create_at",
  });
  expect(
    db
      .prepare(
        "SELECT group_concat(name, ',') AS names FROM (SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('actives','active_registrations') AND name NOT LIKE 'sqlite_%' ORDER BY name)",
      )
      .get(),
  ).toEqual({
    names: "idx_active_registrations_user,idx_actives_date_time,idx_actives_store_id,uq_active_registrations_active_user",
  });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  expect(
    db
      .prepare("SELECT code,name,is_active FROM stores ORDER BY code")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([
    { code: "gg", name: "光谷天地店", is_active: 1 },
    { code: "jdk", name: "街道口店", is_active: 1 },
  ]);
  db.close();
});

it("0079 keeps the two stores that already exist on other environments and adds only the missing one", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(
    "INSERT INTO stores(id,code,name,is_active) VALUES ('preview-store-1','gg','光谷天地店',1)",
  );

  applyMigration(db);

  expect(
    db
      .prepare("SELECT id,code,name FROM stores ORDER BY code")
      .all()
      .map((row) => ({ ...row })),
  ).toEqual([
    { id: "preview-store-1", code: "gg", name: "光谷天地店" },
    { id: "store_002", code: "jdk", name: "街道口店" },
  ]);
  expect(columns(db, "actives")).toContain("is_system_recommended");
  db.close();
});
