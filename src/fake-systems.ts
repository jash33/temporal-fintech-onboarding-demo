// Stand-ins for Northwind's real systems: the KYC vendor, review queue
// and account service all live as tables in ONE Postgres database so
// the demo runs anywhere (docker compose locally, RDS on AWS). Every write is
// an upsert or ON CONFLICT DO NOTHING keyed on something stable, because
// Temporal guarantees at-least-once activity execution.
import { Pool } from 'pg';

export const DEFAULT_DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/northwind';

const SCHEMA = `
  -- KYC vendor side: one check per idempotency key we send
  -- (calls = requests received for the key; a retry adds a request, never a check)
  CREATE TABLE IF NOT EXISTS kyc_requests (
    idempotency_key TEXT PRIMARY KEY, vendor_reference TEXT,
    calls INTEGER DEFAULT 1);
  -- the workflow ID we send, which the vendor echoes back in its webhook
  ALTER TABLE kyc_requests ADD COLUMN IF NOT EXISTS client_reference TEXT;
  -- Compliance review queue (what the reviewer UI reads)
  CREATE TABLE IF NOT EXISTS review_queue (
    application_id TEXT PRIMARY KEY, workflow_id TEXT, reason TEXT,
    created_at TIMESTAMPTZ);
  -- Account service
  CREATE TABLE IF NOT EXISTS accounts (
    application_id TEXT PRIMARY KEY, account_id TEXT, created_at TIMESTAMPTZ);
`;

export class FakeSystems {
  readonly pool: Pool;
  private ready?: Promise<void>;

  constructor(databaseUrl: string = DEFAULT_DATABASE_URL) {
    // RDS requires TLS; the demo accepts the RDS certificate without pinning it.
    const ssl = /sslmode=require/.test(databaseUrl) ? { rejectUnauthorized: false } : undefined;
    this.pool = new Pool({ connectionString: databaseUrl.replace(/[?&]sslmode=require/, ''), ssl, max: 5 });
  }

  /** Creates the tables once per process. Safe to call from every pod. */
  init(): Promise<void> {
    this.ready ??= (async () => {
      const client = await this.pool.connect();
      try {
        // Several pods may start at once: serialise the migration.
        await client.query('SELECT pg_advisory_lock(424242)');
        await client.query(SCHEMA);
      } finally {
        await client.query('SELECT pg_advisory_unlock(424242)').catch(() => undefined);
        client.release();
      }
    })();
    return this.ready;
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    await this.init();
    return (await this.pool.query(sql, params)).rows as T[];
  }

  close() {
    return this.pool.end();
  }
}

// The one shared connection pool for this process. It is created on first use,
// not at import time, because on EKS the worker reads DATABASE_URL from Secrets
// Manager at startup, after this module has been imported.
let shared: FakeSystems | undefined;
export const db = () => (shared ??= new FakeSystems(process.env.DATABASE_URL));
