// Runs against the Postgres in DATABASE_URL.
import { sql, TransactionRollbackError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createDb, db, isPoolUnavailable, POOL_CONNECTION_TIMEOUT_MS, poolConfig } from "./client";

const url = process.env.DATABASE_URL;

// Pools a test made, with the clients each has checked out (tracked through pg's public pool
// events). Any still out (leaked or held) are released before the pool ends.
const pools: { pool: Pool; out: Set<PoolClient> }[] = [];
afterEach(async () => {
  for (const { pool, out } of pools.splice(0)) {
    for (const c of [...out]) c.release();
    await pool.end();
  }
});

// A pool built like the app's, with one connection so it is easy to use up.
function onePool(overrides: { connectionTimeoutMillis?: number } = {}) {
  const pool = new Pool({ ...poolConfig(url), max: 1, ...overrides });
  const out = new Set<PoolClient>();
  pool.on("acquire", (c) => out.add(c));
  pool.on("release", (_err, c) => out.delete(c));
  pools.push({ pool, out });
  return pool;
}

// drizzle wraps a driver error as "Failed query" with the pg error as its cause.
async function elapsed(p: Promise<unknown>) {
  const start = Date.now();
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  const cause = (err as { cause?: unknown } | null)?.cause ?? err;
  return { err, message: cause ? String(cause) : "", ms: Date.now() - start };
}

describe("database pool", () => {
  it("the app's pool gives up waiting for a connection after 10 seconds", () => {
    expect(POOL_CONNECTION_TIMEOUT_MS).toBe(10_000);
    const pool = db.$client as Pool;
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.connectionString).toBe(url);
  });

  it("poolConfig keeps the connection string and sets the timeout", () => {
    expect(poolConfig("postgres://u:p@h:5432/d")).toEqual({
      connectionString: "postgres://u:p@h:5432/d",
      connectionTimeoutMillis: 10_000,
    });
  });

  it("a query fails instead of waiting forever when every connection is in use", async () => {
    const pool = onePool({ connectionTimeoutMillis: 200 });
    const held = await pool.connect(); // uses up the only connection
    const { message, ms } = await elapsed(drizzle({ client: pool }).execute(sql`select 1`));
    expect(message).toMatch(/timeout exceeded when trying to connect/);
    expect(ms).toBeLessThan(5_000);
    held.release();
    // The pool still works once a connection is free.
    const rows = await drizzle({ client: pool }).execute(sql`select 1 as one`);
    expect(rows.rows[0]).toEqual({ one: 1 });
  });

  it("plain drizzle's transaction() leaks its client when BEGIN fails (why createDb replaces it)", async () => {
    // The audit scenario behind #95. Before #96 the next query waited forever; with the
    // timeout it fails after connectionTimeoutMillis.
    const pool = onePool({ connectionTimeoutMillis: 200 });
    const tdb = drizzle({ client: pool });
    const begin = await elapsed(tdb.transaction(async () => {}, { isolationLevel: "not a level" as never }));
    expect(begin.err).toBeTruthy();
    expect(pool.totalCount - pool.idleCount).toBe(1); // the client is still checked out

    const { message, ms } = await elapsed(tdb.execute(sql`select 1`));
    expect(message).toMatch(/timeout exceeded when trying to connect/);
    expect(ms).toBeLessThan(5_000);
  });

  it("without a timeout, the same query is still waiting (why the setting is needed)", async () => {
    const pool = onePool({ connectionTimeoutMillis: 0 }); // pg's default: wait forever
    const tdb = drizzle({ client: pool });
    await tdb.transaction(async () => {}, { isolationLevel: "not a level" as never }).catch(() => {});
    const query = tdb.execute(sql`select 1`).then(
      () => "done",
      () => "failed",
    );
    const waited = await Promise.race([query, new Promise((r) => setTimeout(() => r("still waiting"), 500))]);
    expect(waited).toBe("still waiting");
    // afterEach releases the leaked client, which lets the waiting query finish.
  });
});

// The app's db (createDb) replaces drizzle's transaction() so a client always goes back to the pool.
describe("createDb transactions", () => {
  // One connection, so a leaked client shows at once. Tracks checked-out clients like onePool.
  function oneDb() {
    const tdb = createDb({ ...poolConfig(url), max: 1, connectionTimeoutMillis: 200 });
    const pool = tdb.$client;
    const out = new Set<PoolClient>();
    pool.on("acquire", (c) => out.add(c));
    pool.on("release", (_err, c) => out.delete(c));
    pools.push({ pool, out });
    // pg-pool drops a client released with an error from its list at once (it closes it in the background).
    const removed = () => (pool.totalCount === 0 ? 1 : 0);
    return { tdb, pool, out, removed };
  }
  const badLevel = { isolationLevel: "not a level" as never };

  it("the app's db uses it", () => {
    expect(Object.prototype.hasOwnProperty.call(db, "transaction")).toBe(true);
  });

  it("a failed BEGIN releases the client and closes it, so the next query runs", async () => {
    const { tdb, pool, out, removed } = oneDb();
    const begin = await elapsed(tdb.transaction(async () => "never", badLevel));
    expect(begin.err).toBeTruthy();
    expect(out.size).toBe(0); // nothing left checked out
    expect(removed()).toBe(1); // possibly broken, so closed rather than reused
    const rows = await tdb.execute(sql`select 1 as one`);
    expect(rows.rows[0]).toEqual({ one: 1 });
    // Ten failed BEGINs in a row (more than the app's pool size) still leave the pool usable.
    for (let i = 0; i < 10; i++) await tdb.transaction(async () => {}, badLevel).catch(() => {});
    expect(out.size).toBe(0);
    expect((await tdb.execute(sql`select 2 as two`)).rows[0]).toEqual({ two: 2 });
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it("commits and returns the callback's result, and keeps the client for reuse", async () => {
    const { tdb, pool, out, removed } = oneDb();
    const got = await tdb.transaction(async (tx) => {
      await tx.execute(sql`create temp table t_commit (x int)`);
      await tx.execute(sql`insert into t_commit values (1)`);
      return "done";
    });
    expect(got).toBe("done");
    expect(out.size).toBe(0);
    expect(removed()).toBe(0);
    expect(pool.idleCount).toBe(1);
    // Same connection (temp tables are per session), so the commit went through on it.
    expect((await tdb.execute(sql`select count(*)::int as n from t_commit`)).rows[0]).toEqual({ n: 1 });
  });

  it("rolls back when the callback throws, rethrows that same error and keeps the healthy client", async () => {
    const { tdb, out, removed } = oneDb();
    await tdb.execute(sql`create temp table t_rollback (x int)`);
    const boom = new Error("callback failed");
    const err = await tdb
      .transaction(async (tx) => {
        await tx.execute(sql`insert into t_rollback values (1)`);
        throw boom;
      })
      .catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(out.size).toBe(0);
    expect(removed()).toBe(0);
    expect((await tdb.execute(sql`select count(*)::int as n from t_rollback`)).rows[0]).toEqual({ n: 0 });
  });

  it("tx.rollback() still works and keeps the client", async () => {
    const { tdb, out, removed } = oneDb();
    await tdb.execute(sql`create temp table t_manual (x int)`);
    const err = await tdb
      .transaction(async (tx) => {
        await tx.execute(sql`insert into t_manual values (1)`);
        tx.rollback();
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransactionRollbackError);
    expect(out.size).toBe(0);
    expect(removed()).toBe(0);
    expect((await tdb.execute(sql`select count(*)::int as n from t_manual`)).rows[0]).toEqual({ n: 0 });
  });

  it("a failed COMMIT releases the client and closes it", async () => {
    const { tdb, out, removed } = oneDb();
    const err = await tdb
      .transaction(async (tx) => {
        // A deferred unique check fails only at COMMIT.
        await tx.execute(sql`create temp table t_defer (x int unique deferrable initially deferred) on commit drop`);
        await tx.execute(sql`insert into t_defer values (1), (1)`);
      })
      .catch((e: unknown) => e);
    expect(err).toBeTruthy();
    expect(out.size).toBe(0);
    expect(removed()).toBe(1);
    expect((await tdb.execute(sql`select 1 as one`)).rows[0]).toEqual({ one: 1 });
  });

  it("passes the transaction config through and supports savepoints", async () => {
    const { tdb, out } = oneDb();
    const level = await tdb.transaction(async (tx) => (await tx.execute(sql`show transaction_isolation`)).rows[0], {
      isolationLevel: "serializable",
    });
    expect(level).toEqual({ transaction_isolation: "serializable" });
    await tdb.execute(sql`create temp table t_nested (x int)`);
    await tdb.transaction(async (tx) => {
      await tx.execute(sql`insert into t_nested values (1)`);
      await tx
        .transaction(async (inner) => {
          await inner.execute(sql`insert into t_nested values (2)`);
          inner.rollback();
        })
        .catch(() => {});
    });
    expect((await tdb.execute(sql`select array_agg(x)::int[] as xs from t_nested`)).rows[0]).toEqual({ xs: [1] });
    expect(out.size).toBe(0);
  });

  it("fails with a pool timeout, not a hang, when no connection frees up", async () => {
    const { tdb, pool } = oneDb();
    const held = await pool.connect();
    const { err, ms } = await elapsed(tdb.transaction(async () => {}));
    expect(isPoolUnavailable(err)).toBe(true);
    expect(ms).toBeLessThan(5_000);
    held.release();
  });
});

describe("isPoolUnavailable", () => {
  it("matches pg-pool's two connection-timeout errors, also when wrapped", async () => {
    const pool = onePool({ connectionTimeoutMillis: 100 });
    const held = await pool.connect();
    const wrapped = await drizzle({ client: pool })
      .execute(sql`select 1`)
      .catch((e: unknown) => e);
    held.release();
    expect(isPoolUnavailable(wrapped)).toBe(true); // drizzle's "Failed query" with the pg-pool error as cause
    expect(isPoolUnavailable(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(
      isPoolUnavailable(new Error("Connection terminated due to connection timeout", { cause: new Error("x") })),
    ).toBe(true);
    expect(
      isPoolUnavailable(new Error("wrapper", { cause: new Error("timeout exceeded when trying to connect") })),
    ).toBe(true);
  });

  it("does not match other errors", async () => {
    const sqlError = await db.execute(sql`select 1/0`).catch((e: unknown) => e);
    expect(isPoolUnavailable(sqlError)).toBe(false);
    expect(isPoolUnavailable(new Error("Connection terminated unexpectedly"))).toBe(false);
    expect(isPoolUnavailable(new Error("timeout exceeded when trying to connect to Twilio"))).toBe(false);
    expect(isPoolUnavailable("timeout exceeded when trying to connect")).toBe(false);
    expect(isPoolUnavailable(null)).toBe(false);
    expect(isPoolUnavailable(undefined)).toBe(false);
  });
});
