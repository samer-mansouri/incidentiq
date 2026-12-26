import pg from 'pg';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { extractSqlOperation, withClientSpan } from './spans.js';
import { generateSpanId } from './trace.js';

const { Pool } = pg;

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
}

export interface SimDb extends Queryable {
  connect(): Promise<SimDbClient>;
  end(): Promise<void>;
}

export interface SimDbClient extends Queryable {
  /** Pass an error to discard the connection instead of returning it to the pool. */
  release(err?: Error | boolean): void;
}

export function runTracedQuery<R extends QueryResultRow = QueryResultRow>(
  queryable: Queryable,
  text: string,
  values?: unknown[],
  peerService = 'sim-postgres'
): Promise<QueryResult<R>> {
  const operation = extractSqlOperation(text);
  return withClientSpan(
    {
      name: `DB ${operation}`,
      peerService,
      peerKind: 'database',
      spanId: generateSpanId(),
      attributes: {
        'db.system': 'postgresql',
        'db.operation': operation
      }
    },
    () => queryable.query<R>(text, values)
  );
}

export function wrapSimDbWithSpans(db: SimDb, peerService = 'sim-postgres'): SimDb {
  return {
    query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) {
      return runTracedQuery<R>(db, text, values, peerService);
    },
    async connect(): Promise<SimDbClient> {
      const client = await db.connect();
      return {
        query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) {
          return runTracedQuery<R>(client, text, values, peerService);
        },
        release(err?: Error | boolean) {
          client.release(err);
        }
      };
    },
    end() {
      return db.end();
    }
  };
}

export function createSimPool(connectionString = process.env.DATABASE_URL_SIMULATION): SimDb {
  if (!connectionString) {
    throw new Error('DATABASE_URL_SIMULATION is required for simulation database access');
  }

  const pool = new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 300_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 10_000,
    // The server cannot time out a query it never received, so a dead connection needs a client-side limit.
    query_timeout: 8_000,
    idle_in_transaction_session_timeout: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5_000
  });

  pool.on('connect', (client: PoolClient) => {
    void client.query("SET search_path TO simulation; SET lock_timeout = '5s'");
  });

  pool.on('error', () => {
    // Prevent unhandled idle-client error events from destabilizing the pool
  });

  return wrapSimDbWithSpans(pool);
}

export async function checkDbReady(db: Queryable): Promise<boolean> {
  try {
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function withTransaction<T>(
  db: SimDb,
  fn: (client: SimDbClient) => Promise<T>
): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (err instanceof Error && err.message === 'Query read timeout') {
      // A rollback would only wait behind the query that never answered.
      broken = err;
      throw err;
    }
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // The connection is in an unknown state, so it must not serve another request.
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(broken);
  }
}
