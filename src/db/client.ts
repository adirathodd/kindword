import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient, PoolConfig } from "pg";
import * as schema from "./schema";

// How long a query waits for a pool connection (a free client, or a new connection to
// Postgres) before it fails. Without it, pg waits forever. With it, the query throws. A job
// step that throws is retried by the queue (D-11) and shows on the jobs-ran check; job loops
// that catch errors per row rethrow it (see isPoolUnavailable) so the run fails instead of
// spending 10 seconds on every remaining row.
// 10 seconds is far above a normal wait and well inside a job's run time.
export const POOL_CONNECTION_TIMEOUT_MS = 10_000;

export function poolConfig(connectionString: string | undefined): PoolConfig {
  return { connectionString, connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS };
}

// The two errors pg-pool throws when it cannot hand out a connection within
// connectionTimeoutMillis: every client is checked out, or a new connection to Postgres did not
// open in time.
const POOL_UNAVAILABLE = ["timeout exceeded when trying to connect", "Connection terminated due to connection timeout"];

// True when the error (or what it wraps: drizzle puts the pg error in `cause`) is a pool
// connection timeout. The database is then unreachable for every row, not just this one, so a
// job loop that catches errors per row must rethrow it: the step fails and the queue retries the
// whole run later (D-11) instead of the loop waiting 10 seconds per row until the function is
// killed. Only the fixed pg-pool messages are compared; nothing is logged.
export function isPoolUnavailable(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = x.cause, i++)
    if (POOL_UNAVAILABLE.some((m) => x instanceof Error && x.message === m)) return true;
  return false;
}

// Keep these options the same as the base drizzle(...) call in createDb (logger, casing, cache if ever added), or
// transactions would run without them.
const clientDb = (client: PoolClient) => drizzle({ client, schema });

// drizzle-orm 0.45's transaction() checks a client out of the pool and runs BEGIN before its
// try/finally, so a failed BEGIN (a dropped connection, a Postgres restart) never releases the
// client. Ten of those leave the pool empty and every later query on the warm instance fails,
// including the Twilio STOP webhook (/api/sms/inbound; Twilio does not retry inbound messages).
// This replaces it: the client is checked out here and always released. A client whose BEGIN,
// COMMIT or ROLLBACK failed may be broken or still inside a transaction, so it is released with
// the error, which makes pg-pool close it instead of handing it to the next query. When only the
// callback failed and drizzle rolled back, the client is healthy and goes back to the pool.
// The transaction itself still runs through drizzle (on that one client), so savepoints, config
// (isolation level, read only) and the tx type are unchanged.
export function createDb(config: PoolConfig) {
  const base = drizzle({ connection: config, schema });
  const pool = base.$client;
  const perClient = new WeakMap<PoolClient, ReturnType<typeof clientDb>>();
  const transaction: typeof base.transaction = async (fn, txConfig) => {
    const client = await pool.connect();
    let callbackError: { e: unknown } | undefined;
    let broken: Error | undefined;
    try {
      let tdb = perClient.get(client);
      if (!tdb) perClient.set(client, (tdb = clientDb(client)));
      return await tdb.transaction(async (tx) => {
        try {
          return await fn(tx);
        } catch (e) {
          callbackError = { e };
          throw e;
        }
      }, txConfig);
    } catch (e) {
      // Not the callback's own error: BEGIN or COMMIT failed, or ROLLBACK failed and replaced it.
      if (!callbackError || callbackError.e !== e) broken = e instanceof Error ? e : new Error("transaction failed");
      throw e;
    } finally {
      client.release(broken);
    }
  };
  return Object.assign(base, { transaction });
}

export const db = createDb(poolConfig(process.env.DATABASE_URL));
export type Db = typeof db;
