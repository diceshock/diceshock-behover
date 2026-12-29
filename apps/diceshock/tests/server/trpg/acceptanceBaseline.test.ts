import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const normalizeNewlines = (value: string) => value.replace(/\r\n?/g, "\n");
const migrationFilePattern = /^\d{4}_.+\.sql$/;

type D1Binding = {
  environment: string;
  binding: string;
  migrationsDir: string | undefined;
};

const parseD1Bindings = (toml: string) => {
  const bindings: D1Binding[] = [];
  let current: D1Binding | undefined;
  const finishCurrent = () => {
    if (current) bindings.push(current);
    current = undefined;
  };

  for (const line of toml.split("\n")) {
    const header = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/);
    if (header) {
      finishCurrent();
      const d1Section = header[1].match(/^(?:env\.([^.]+)\.)?d1_databases$/);
      if (d1Section) {
        current = {
          environment: d1Section[1] ?? "default",
          binding: "",
          migrationsDir: undefined,
        };
      }
      continue;
    }
    if (!current) continue;
    const entry = line.match(
      /^\s*(binding|migrations_dir)\s*=\s*"([^"]*)"\s*(?:#.*)?$/,
    );
    if (!entry) continue;
    if (entry[1] === "binding") {
      current.binding = entry[2];
    } else {
      current.migrationsDir = entry[2];
    }
  }
  finishCurrent();
  return bindings;
};

it("imports the acceptance baseline and seed data without historical admin identities", () => {
  const baseline = normalizeNewlines(
    readFileSync(
      new URL("../../../../../deploy/acceptance-baseline.sql", import.meta.url),
      "utf8",
    ),
  );
  expect(baseline).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/m);
  expect(baseline).not.toMatch(/PRAGMA\s+foreign_keys/i);

  const docs = normalizeNewlines(
    readFileSync(
      new URL(
        "../../../../../docs/miniapp-acceptance-20261219.md",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  expect(docs).toContain("__PHONE_D__");
  expect(docs).not.toContain("__PHONE_H__");
  const seedBlock = docs.match(/```sql\n([\s\S]*?)```/)?.[1];
  expect(seedBlock).toBeTruthy();
  const seed = (seedBlock ?? "")
    .replaceAll("__PHONE_A__", "13900000001")
    .replaceAll("__PHONE_B__", "13900000002")
    .replaceAll("__PHONE_D__", "13900000004");

  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(seed);

  expect(
    db.prepare("SELECT count(*) AS n FROM user WHERE role='admin'").get()?.n,
  ).toBe(0);
  expect(db.prepare("SELECT count(*) AS n FROM user").get()?.n).toBe(3);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM account WHERE provider='SMS' AND userId IN ('accept-member','accept-disabled','accept-host')",
      )
      .get()?.n,
  ).toBe(3);
  expect(
    db
      .prepare(
        "SELECT group_concat(userId, ',') AS ids FROM (SELECT userId FROM account WHERE provider='SMS' ORDER BY userId)",
      )
      .get()?.ids,
  ).toBe("accept-disabled,accept-host,accept-member");

  const member = db
    .prepare(
      "SELECT i.points, (SELECT sum(amount) FROM user_membership_plans WHERE user_id=i.id AND plan_type='stored_value') AS balance FROM user_info i WHERE i.id='accept-member'",
    )
    .get();
  expect(member?.points).toBe(188);
  expect(member?.balance).toBe(12300);
  const disabled = db
    .prepare(
      "SELECT u.disabled, i.points, (SELECT sum(amount) FROM user_membership_plans WHERE user_id=i.id AND plan_type='stored_value') AS balance FROM user u JOIN user_info i ON i.id=u.id WHERE u.id='accept-disabled'",
    )
    .get();
  expect(disabled?.disabled).toBe(1);
  expect(disabled?.points).toBe(66);
  expect(disabled?.balance).toBe(500);

  const host = db
    .prepare("SELECT role, disabled FROM user WHERE id='accept-host'")
    .get();
  expect(host?.role).toBe("host");
  expect(host?.disabled).toBe(0);
  const hostAccess = db
    .prepare(
      "SELECT store_id, staff, host FROM trpg_access WHERE user_id='accept-host'",
    )
    .all();
  expect(hostAccess).toEqual([{ store_id: "accept-store", staff: 0, host: 1 }]);

  const history = db
    .prepare(
      "SELECT s.status AS session_status, r.status AS registration_status FROM trpg_sessions s JOIN trpg_registrations r ON r.session_id=s.id WHERE s.id='accept-session-1' AND r.user_id='accept-member'",
    )
    .get();
  expect(history?.session_status).toBe("completed");
  expect(history?.registration_status).toBe("confirmed");
  db.close();
});

it("keeps the acceptance baseline outside migration scans and only 0078+ in post-baseline", () => {
  const wrangler = normalizeNewlines(
    readFileSync(
      new URL("../../../../../apps/diceshock/wrangler.toml", import.meta.url),
      "utf8",
    ),
  );
  const d1Bindings = parseD1Bindings(wrangler);
  for (const environment of ["default", "preview"]) {
    const dbBindings = d1Bindings.filter(
      (binding) =>
        binding.environment === environment && binding.binding === "DB",
    );
    expect(dbBindings).toHaveLength(1);
    expect(dbBindings[0].migrationsDir).toBe("../../drizzle");
  }

  const drizzleDir = new URL("../../../../../drizzle/", import.meta.url);
  const drizzleSql = readdirSync(drizzleDir).filter((name) =>
    name.endsWith(".sql"),
  );
  expect(drizzleSql).not.toContain("acceptance-baseline.sql");
  expect(drizzleSql.every((name) => migrationFilePattern.test(name))).toBe(
    true,
  );

  const postDir = new URL(
    "../../../../../drizzle-post-baseline/",
    import.meta.url,
  );
  const postSql = readdirSync(postDir).filter((name) => name.endsWith(".sql"));
  expect(postSql).not.toContain("acceptance-baseline.sql");
  expect(postSql.every((name) => migrationFilePattern.test(name))).toBe(true);
  for (const name of postSql) {
    expect(Number(name.slice(0, 4))).toBeGreaterThanOrEqual(78);
  }
  expect(
    readdirSync(new URL("../../../../../deploy/", import.meta.url)).includes(
      "acceptance-baseline.sql",
    ),
  ).toBe(true);
});

it("0078 accepts report mail without losing existing rows or constraints", () => {
  const baseline = normalizeNewlines(
    readFileSync(
      new URL("../../../../../deploy/acceptance-baseline.sql", import.meta.url),
      "utf8",
    ),
  );
  const mainMigration = normalizeNewlines(
    readFileSync(
      new URL(
        "../../../../../drizzle/0078_trpg_mail_report_kind.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const postBaselineMigration = normalizeNewlines(
    readFileSync(
      new URL(
        "../../../../../drizzle-post-baseline/0078_trpg_mail_report_kind.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  expect(postBaselineMigration).toBe(mainMigration);

  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(
    "INSERT INTO \"user\"(id,name,role,disabled) VALUES ('mail-user','验收玩家','customer',0)",
  );
  const insert = db.prepare(
    "INSERT INTO trpg_mail(id,user_id,kind,message,created_at,request_id) VALUES (?,?,?,?,?,?)",
  );
  insert.run(
    "mail-1",
    "mail-user",
    "suggestion",
    "existing suggestion",
    1,
    "req-1",
  );
  insert.run("mail-2", "mail-user", "wish", "existing wish", 2, "req-2");

  db.exec(postBaselineMigration);
  expect(
    db.prepare("SELECT id,kind,message FROM trpg_mail ORDER BY id").all(),
  ).toEqual([
    { id: "mail-1", kind: "suggestion", message: "existing suggestion" },
    { id: "mail-2", kind: "wish", message: "existing wish" },
  ]);
  expect(() =>
    insert.run("mail-3", "mail-user", "report", "report content", 3, "req-3"),
  ).not.toThrow();
  expect(() =>
    insert.run("mail-4", "mail-user", "other", "invalid", 4, "req-4"),
  ).toThrow();
  expect(() =>
    insert.run("mail-5", "mail-user", "suggestion", "duplicate", 5, "req-1"),
  ).toThrow();
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='trpg_mail_created'",
      )
      .get(),
  ).toEqual({ name: "trpg_mail_created" });
  db.close();
});

it("0079 adds the gstone cover lookup index and mirrors it for acceptance", () => {
  const baseline = normalizeNewlines(
    readFileSync(
      new URL("../../../../../deploy/acceptance-baseline.sql", import.meta.url),
      "utf8",
    ),
  );
  const mainMigration = normalizeNewlines(
    readFileSync(
      new URL(
        "../../../../../drizzle/0079_board_games_gstone_index.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const postBaselineMigration = normalizeNewlines(
    readFileSync(
      new URL(
        "../../../../../drizzle-post-baseline/0079_board_games_gstone_index.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  expect(postBaselineMigration).toBe(mainMigration);

  const db = new DatabaseSync(":memory:");
  db.exec(baseline);
  db.exec(postBaselineMigration);
  const indexColumns = db
    .prepare(
      "SELECT name FROM pragma_index_info('idx_board_games_gstone_id_remove_date') ORDER BY seqno",
    )
    .all()
    .map((row) => row.name);
  expect(indexColumns).toEqual(["gstone_id", "removeDate"]);

  const activePlan = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT CAST(content AS TEXT) AS content FROM board_games_table WHERE gstone_id = ? AND removeDate = 0 LIMIT 1",
    )
    .all(645)
    .map((row) => row.detail)
    .join(" ");
  expect(activePlan).toContain(
    "USING INDEX idx_board_games_gstone_id_remove_date",
  );
  const historicalPlan = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT CAST(content AS TEXT) AS content FROM board_games_table WHERE gstone_id = ? AND removeDate > 0 ORDER BY removeDate DESC LIMIT 1",
    )
    .all(645)
    .map((row) => row.detail)
    .join(" ");
  expect(historicalPlan).toContain(
    "USING INDEX idx_board_games_gstone_id_remove_date",
  );
  db.close();
});
