import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import dbFactory from "@lib/db";

/**
 * In-memory SQLite fixture for player-organized actives. The tables mirror the
 * drizzle schema plus migration 0063 (game_kind / format); the D1 adapter is
 * the same shape used by the trpg tests so production SQL is exercised.
 */
export function createActiveDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT, email TEXT, emailVerified INTEGER, image TEXT, role TEXT NOT NULL DEFAULT 'customer', disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE user_info (id TEXT PRIMARY KEY REFERENCES "user"(id), uid TEXT NOT NULL, nickname TEXT NOT NULL, phone TEXT, points INTEGER, create_at INTEGER, avatar_url TEXT, meta TEXT, preferred_store_id TEXT, preferred_locale TEXT, preferred_theme TEXT);
    CREATE TABLE account (userId TEXT REFERENCES "user"(id), type TEXT, provider TEXT NOT NULL, providerAccountId TEXT NOT NULL, PRIMARY KEY(provider, providerAccountId));
    CREATE TABLE stores (id TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT NOT NULL, address TEXT, is_active INTEGER, inventory_mode TEXT NOT NULL DEFAULT 'shared' CHECK (inventory_mode IN ('shared','managed')), created_at INTEGER);
    CREATE TABLE board_games_table (id TEXT PRIMARY KEY, sch_name TEXT, eng_name TEXT, gstone_id INTEGER, gstone_rating REAL, category TEXT, mode TEXT, player_num TEXT, best_player_num TEXT, content BLOB, removeDate INTEGER);
    CREATE TABLE actives (
      id TEXT PRIMARY KEY,
      creator_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      board_game_id TEXT REFERENCES board_games_table(id),
      store_id TEXT REFERENCES stores(id),
      game_kind TEXT NOT NULL DEFAULT 'board',
      format TEXT,
      date TEXT NOT NULL,
      time TEXT,
      max_players INTEGER NOT NULL,
      content TEXT,
      is_game INTEGER DEFAULT 1,
      is_system_recommended INTEGER DEFAULT 0,
      hidden_at INTEGER,
      hidden_reason TEXT,
      create_at INTEGER,
      update_at INTEGER
    );
    CREATE TABLE store_inventory (id TEXT PRIMARY KEY, store_id TEXT REFERENCES stores(id), board_game_id TEXT REFERENCES board_games_table(id), quantity INTEGER DEFAULT 0, status TEXT DEFAULT 'available', notes TEXT, created_at INTEGER);
    CREATE TABLE user_notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      link TEXT,
      read_at INTEGER,
      create_at INTEGER NOT NULL
    );
    CREATE TABLE active_registrations (
      id TEXT PRIMARY KEY,
      active_id TEXT NOT NULL REFERENCES actives(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      is_watching INTEGER DEFAULT 0,
      create_at INTEGER
    );
    CREATE UNIQUE INDEX uq_active_registrations_active_user
      ON active_registrations(active_id, user_id);
    CREATE UNIQUE INDEX uq_store_inventory_store_game
      ON store_inventory(store_id, board_game_id);
    CREATE TABLE board_game_sync_batches (
      seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      date INTEGER NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'staging'
        CHECK (status IN ('staging','complete','consumed','failed')),
      next_page INTEGER NOT NULL DEFAULT 0,
      total_fetched INTEGER NOT NULL DEFAULT 0,
      claim_token TEXT,
      guard INTEGER NOT NULL DEFAULT 0 CHECK (guard = 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_board_game_sync_batches_status
      ON board_game_sync_batches(status, updated_at);
    CREATE INDEX idx_board_games_sync
      ON board_games_table(gstone_id, removeDate, id);
    CREATE INDEX idx_board_games_remove_date
      ON board_games_table(removeDate);
    CREATE INDEX idx_actives_board_game_id
      ON actives(board_game_id);
  `);

  class Statement {
    constructor(
      readonly query: string,
      readonly params: SQLInputValue[] = [],
    ) {}
    bind(...params: SQLInputValue[]) {
      return new Statement(this.query, params);
    }
    /** Mirrors D1's cap so tests catch over-long parameter lists. */
    private assertParamLimit() {
      if (this.params.length > 100)
        throw new Error(
          `D1_ERROR: too many SQL variables (${this.params.length} > 100)`,
        );
    }
    async raw() {
      this.assertParamLimit();
      const stmt = sqlite.prepare(this.query);
      stmt.setReturnArrays(true);
      return stmt.all(...this.params);
    }
    async all() {
      this.assertParamLimit();
      const stmt = sqlite.prepare(this.query);
      const results = stmt.all(...this.params);
      return { results, success: true, meta: { changes: 0 } };
    }
    async first(column?: string) {
      this.assertParamLimit();
      const row = sqlite.prepare(this.query).get(...this.params);
      return column ? (row?.[column] ?? null) : (row ?? null);
    }
    async run() {
      this.assertParamLimit();
      // D1's run() also returns rows for statements with RETURNING.
      if (/\breturning\b/i.test(this.query)) {
        const results = sqlite.prepare(this.query).all(...this.params);
        return {
          results,
          success: true,
          meta: { changes: results.length, last_row_id: 0 },
        };
      }
      const result = sqlite.prepare(this.query).run(...this.params);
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

  const d1 = {
    prepare: (query: string) => new Statement(query),
    batch: async (statements: Statement[]) => {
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
    },
  } as unknown as Parameters<typeof dbFactory>[0];

  sqlite.exec(`
    INSERT INTO "user"(id,name,role) VALUES ('admin','Admin','admin'),('staff','Staff','staff'),('alice','Alice','customer'),('bob','Bob','customer'),('carol','Carol','customer'),('dave','Dave','customer'),('outsider','Outsider','customer');
    INSERT INTO user_info(id,uid,nickname,phone,points) SELECT id,id,name,'13800000000',0 FROM "user";
    INSERT INTO account(userId,type,provider,providerAccountId) VALUES ('alice','oauth','wechat-miniapp:test','openid-alice');
    INSERT INTO stores(id,code,name,is_active,inventory_mode) VALUES ('s1','s1','Store One',1,'managed');
    INSERT INTO board_games_table(id,sch_name,eng_name,player_num,best_player_num,removeDate) VALUES ('g1','Test Game','Test Game EN','[2,3,4]','[3]',0),('g2','Other Game','Other Game EN','[2,4]','[4]',0);
    INSERT INTO store_inventory(id,store_id,board_game_id,quantity,status) VALUES ('inv1','s1','g1',2,'available');
  `);

  return { db: dbFactory(d1), d1, sqlite };
}
