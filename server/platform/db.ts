import { Kysely, PostgresDialect, type Transaction } from "kysely";
import { Client, DatabaseError, Pool, types } from "pg";
import type { DB } from "../../db/types.ts";
import { env } from "./env.ts";
import { log } from "./log.ts";

// QQ numbers and bigint ids stay far below 2^53, so int8 is safe as a JS number.
types.setTypeParser(types.builtins.INT8, Number);

const pool = new Pool({ connectionString: env.DATABASE_URL, max: 10 });
// Idle connections break when PostgreSQL restarts. pg drops them from the pool,
// but crashes the process if nobody listens for the error.
pool.on("error", (error) => log("error", "Idle database connection failed", { error }));

export const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });

// Two transactions locking the same rows in opposite orders (a reply and a reaction on its
// thread, say) make PostgreSQL abort one of them as a deadlock. Run again, it goes through. What a
// transaction does must therefore be database work only, which the abort rolled back.
const ATTEMPTS = 3;

export async function transaction<T>(work: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().execute(work);
    } catch (error) {
      if (!(error instanceof DatabaseError && error.code === "40P01") || attempt === ATTEMPTS) {
        throw error;
      }
      log("warn", "Deadlock, running the transaction again", { attempt });
    }
  }
}

function listenFailed(error: unknown) {
  log("warn", "LISTEN connection failed", { error });
}

// What a channel's NOTIFY carries; null right after (re)connecting, when any may have been missed.
type OnNotify = (payload: string | null) => void;

// A connection of its own, outside the pool, waiting for NOTIFY on these channels. Lost, it
// connects again a second later.
export function listen(channels: Record<string, OnNotify>) {
  async function connect() {
    const client = new Client({ connectionString: env.DATABASE_URL });
    client.on("error", listenFailed);
    try {
      await client.connect();
    } catch (error) {
      listenFailed(error);
      setTimeout(() => void connect(), 1000);
      return;
    }
    client.on("notification", (n) => channels[n.channel](n.payload ?? ""));
    client.on("end", () => setTimeout(() => void connect(), 1000));
    // A failure here ends the connection as well, so it connects again.
    await client
      .query(
        Object.keys(channels)
          .map((c) => `LISTEN ${c};`)
          .join(" "),
      )
      .then(() => Object.values(channels).forEach((onNotify) => onNotify(null)), listenFailed);
  }
  void connect();
}
