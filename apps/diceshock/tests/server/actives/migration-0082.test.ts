import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const ROOT = new URL("../../../../../", import.meta.url);
const baseline = readFileSync(
  new URL("deploy/acceptance-baseline.sql", ROOT),
  "utf8",
);
const migration = readFileSync(
  new URL("drizzle/0082_board_game_sync_batches.sql", ROOT),
  "utf8",
);

function applyMigration(db: DatabaseSync) {
  for (const chunk of migration.split("--> statement-breakpoint")) {
    if (chunk.trim()) db.exec(chunk);
  }
}

it("0082 is mirrored in post-baseline for acceptance snapshots", () => {
  const mirrored = readFileSync(
    new URL("drizzle-post-baseline/0082_board_game_sync_batches.sql", ROOT),
    "utf8",
  );
  expect(mirrored).toBe(migration);
});

it("0082 creates the batch lifecycle table, guard constraint and sync indexes", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  applyMigration(db);

  const columns = db
    .prepare("PRAGMA table_info('board_game_sync_batches')")
    .all() as Array<{ name: string }>;
  expect(columns.map((column) => column.name)).toEqual([
    "seq",
    "date",
    "status",
    "next_page",
    "total_fetched",
    "claim_token",
    "guard",
    "created_at",
    "updated_at",
  ]);

  db.prepare(
    `INSERT INTO board_game_sync_batches
       (date,status,next_page,total_fetched,created_at,updated_at)
     VALUES (1,'staging',0,0,1,1)`,
  ).run();
  expect(() =>
    db
      .prepare("UPDATE board_game_sync_batches SET guard=1 WHERE date=1")
      .run(),
  ).toThrow();
  expect(() =>
    db
      .prepare("UPDATE board_game_sync_batches SET status='bogus' WHERE date=1")
      .run(),
  ).toThrow();

  const indexes = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  expect(indexes).toContain("idx_board_game_sync_batches_status");
  expect(indexes).toContain("idx_board_games_sync");
  expect(indexes).toContain("idx_board_games_remove_date");
  expect(indexes).toContain("idx_actives_board_game_id");
  db.close();
});
