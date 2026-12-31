import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import dbFactory from "@lib/db";

// Executes the production Drizzle SQL against SQLite, not a canned query mock.
export function createDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE "user" (id TEXT PRIMARY KEY,name TEXT,email TEXT,emailVerified INTEGER,image TEXT,role TEXT NOT NULL DEFAULT 'customer',disabled INTEGER NOT NULL DEFAULT 0,auth_version INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE user_info (id TEXT PRIMARY KEY REFERENCES "user"(id),uid TEXT NOT NULL,nickname TEXT NOT NULL,phone TEXT,points INTEGER,create_at INTEGER,avatar_url TEXT,meta TEXT,preferred_store_id TEXT,preferred_locale TEXT,preferred_theme TEXT);
 CREATE TABLE stores (id TEXT PRIMARY KEY,code TEXT,name TEXT NOT NULL,address TEXT,is_active INTEGER,inventory_mode TEXT NOT NULL DEFAULT 'shared',created_at INTEGER);
 CREATE TABLE tables (id TEXT PRIMARY KEY,name TEXT,store_id TEXT REFERENCES stores(id),capacity INTEGER,status TEXT,scope TEXT,type TEXT,description TEXT,code TEXT,create_at INTEGER,update_at INTEGER);
 CREATE TABLE user_membership_plans (id TEXT,user_id TEXT,plan_type TEXT,amount INTEGER,points INTEGER,note TEXT,order_id TEXT,start_date INTEGER NOT NULL DEFAULT 0,end_date INTEGER,create_at INTEGER,update_at INTEGER);
 CREATE TABLE table_occupancy (id TEXT PRIMARY KEY,table_id TEXT,user_id TEXT,temp_id TEXT,seats INTEGER,status TEXT,start_at INTEGER,end_at INTEGER,settled_at INTEGER,pricing_snapshot_id TEXT,final_price INTEGER,final_points INTEGER,settled_price INTEGER,settled_points INTEGER,note TEXT);
 CREATE TABLE mahjong_registrations (id TEXT PRIMARY KEY,user_id TEXT NOT NULL UNIQUE,phone TEXT NOT NULL,gsz_id INTEGER,gsz_name TEXT,gsz_synced INTEGER NOT NULL DEFAULT 0,gsz_error TEXT,gsz_synced_at INTEGER,registered_at INTEGER);
 CREATE TABLE user_business_card (id TEXT PRIMARY KEY,share_phone INTEGER DEFAULT 0,wechat TEXT,qq TEXT,custom_content TEXT,create_at INTEGER,update_at INTEGER);
 CREATE TABLE actives (id TEXT PRIMARY KEY,creator_id TEXT NOT NULL);
 CREATE TABLE active_registrations (id TEXT PRIMARY KEY,active_id TEXT NOT NULL,user_id TEXT NOT NULL,is_watching INTEGER,create_at INTEGER,UNIQUE(active_id,user_id));
 CREATE TABLE user_notifications (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,type TEXT,title TEXT,body TEXT,link TEXT,read_at INTEGER,create_at INTEGER);
 CREATE TABLE user_credentials (user_id TEXT PRIMARY KEY,password_hash TEXT,algorithm TEXT,salt TEXT,iterations INTEGER,created_at INTEGER,updated_at INTEGER);
 CREATE TABLE qr_login_sessions (id TEXT PRIMARY KEY,creator_token TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',user_id TEXT,confirm_token TEXT,expires_at INTEGER NOT NULL,create_at INTEGER NOT NULL,auth_version INTEGER);
 CREATE TABLE account_merge_assertions (ok INTEGER NOT NULL CHECK (ok = 1));
 CREATE TABLE wechat_unionid_claims (unionid TEXT PRIMARY KEY,user_id TEXT NOT NULL,updated_at INTEGER NOT NULL,write_token TEXT);
 CREATE TABLE oauth_cleanup_jobs (id TEXT PRIMARY KEY,account_write_token TEXT,account_user_id TEXT,account_provider TEXT,account_provider_id TEXT,claim_write_token TEXT,claim_unionid TEXT,claim_user_id TEXT,created_user_id TEXT,created_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,last_error TEXT,next_attempt_at INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE oauth_cleanup_state (id INTEGER PRIMARY KEY CHECK (id = 1),cursor_created_at INTEGER NOT NULL DEFAULT 0,cursor_id TEXT NOT NULL DEFAULT '');
 INSERT INTO oauth_cleanup_state(id,cursor_created_at,cursor_id) VALUES (1,0,'');
 CREATE TABLE user_badges (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,badge_type TEXT,badge_rank INTEGER,category TEXT,period_label TEXT,title TEXT,awarded_at INTEGER,created_at INTEGER);
 CREATE TABLE user_preferences (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,raw_text TEXT,rrule TEXT,categories TEXT,player_count INTEGER,enabled INTEGER DEFAULT 1);
 CREATE TABLE session (sessionToken TEXT PRIMARY KEY,userId TEXT REFERENCES "user"(id),expires INTEGER,auth_version INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE sms_codes (phone TEXT PRIMARY KEY,code_hash TEXT NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,consumed_at INTEGER);
 CREATE TABLE account (userId TEXT REFERENCES "user"(id),type TEXT NOT NULL,provider TEXT NOT NULL,providerAccountId TEXT NOT NULL,refresh_token TEXT,access_token TEXT,expires_at INTEGER,token_type TEXT,scope TEXT,id_token TEXT,session_state TEXT,write_token TEXT,PRIMARY KEY(provider,providerAccountId));
 `);
  sqlite.exec(
    readFileSync(
      new URL("../../../../../drizzle/0056_trpg_workflow.sql", import.meta.url),
      "utf8",
    ),
  );
  sqlite.exec(
    readFileSync(
      new URL(
        "../../../../../drizzle/0057_trpg_session_type.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  sqlite.exec(
    readFileSync(
      new URL(
        "../../../../../drizzle/0058_trpg_member_services.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  sqlite.exec(
    readFileSync(
      new URL(
        "../../../../../drizzle/0060_trpg_location_tbd.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  sqlite.exec(
    readFileSync(
      new URL(
        "../../../../../drizzle/0078_trpg_mail_report_kind.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  class Statement {
    constructor(
      readonly query: string,
      readonly params: SQLInputValue[] = [],
    ) {}
    bind(...params: SQLInputValue[]) {
      return new Statement(this.query, params);
    }
    async raw() {
      const stmt = sqlite.prepare(this.query);
      stmt.setReturnArrays(true);
      return stmt.all(...this.params);
    }
    async all() {
      const stmt = sqlite.prepare(this.query);
      const results = stmt.all(...this.params);
      return { results, success: true, meta: { changes: 0 } };
    }
    async first(column?: string) {
      const row = sqlite.prepare(this.query).get(...this.params);
      return column ? (row?.[column] ?? null) : (row ?? null);
    }
    async run() {
      const statement = sqlite.prepare(this.query);
      if (/\breturning\b/i.test(this.query)) {
        const rows = statement.all(...this.params);
        return {
          results: rows,
          success: true,
          meta: { changes: rows.length, last_row_id: 0 },
        };
      }
      const result = statement.run(...this.params);
      return {
        results: [],
        success: true,
        meta: {
          changes: Number(result.changes),
          last_row_id: Number(result.lastInsertRowid),
        },
      };
    }
  }
  let batchQueue: Promise<unknown> = Promise.resolve();
  let beforeBatch: (() => void | Promise<void>) | null = null;
  const runBatch = async (statements: Statement[]) => {
    if (beforeBatch) {
      const hook = beforeBatch;
      beforeBatch = null;
      await hook();
    }
    sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  };
  const d1 = {
    prepare: (query: string) => new Statement(query),
    // D1 serializes write batches; emulate that so concurrency tests do not
    // accidentally nest BEGIN/COMMIT in node:sqlite.
    batch: (statements: Statement[]) => {
      const next = batchQueue.then(
        () => runBatch(statements),
        () => runBatch(statements),
      );
      batchQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  } as unknown as Parameters<typeof dbFactory>[0];
  sqlite.exec(`INSERT INTO stores(id,code,name,is_active) VALUES ('a','a','Store A',1),('b','b','Store B',1);
 INSERT INTO tables(id,name,store_id,capacity,status,scope,type,code) VALUES ('ta','Table A','a',6,'active','trpg','fixed','ta'),('tb','Table B','b',6,'active','trpg','fixed','tb');
 INSERT INTO "user"(id,name,role) VALUES ('admin','Admin','admin'),('staff','Staff','staff'),('host','Host','customer'),('p1','P1','customer'),('p2','P2','customer'),('outsider','Outsider','customer');
 INSERT INTO user_info(id,uid,nickname,phone,points) SELECT id,id,name,'13800000000',0 FROM "user";
 INSERT INTO trpg_access(user_id,store_id,staff,host) VALUES ('staff','a',1,0),('host','a',0,1),('host','b',0,1);`);
  return {
    db: dbFactory(d1),
    d1,
    sqlite,
    /** Test-only hook: runs once immediately before the next D1 batch. */
    setBeforeBatch: (hook: () => void | Promise<void>) => {
      beforeBatch = hook;
    },
  };
}
