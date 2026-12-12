// Stand-ins for Northwind's real systems: the document store, KYC vendor,
// review queue, account service and audit log all live as tables in ONE
// Postgres database so the demo runs anywhere (docker compose locally, RDS on
// AWS). Every write is an upsert or ON CONFLICT DO NOTHING keyed on something
// stable, because Temporal guarantees at-least-once activity execution.
import { Pool } from 'pg';

export const DEFAULT_DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/northwind';

const SCHEMA = `
  -- Signup service
  CREATE TABLE IF NOT EXISTS applications (
    application_id TEXT PRIMARY KEY, applicant_name TEXT, country TEXT,
    status TEXT, updated_at TIMESTAMPTZ);
  -- Compliance audit log (the long-retention system of record)
  CREATE TABLE IF NOT EXISTS audit_log (
    idempotency_key TEXT PRIMARY KEY, application_id TEXT, status TEXT,
    detail TEXT, at TIMESTAMPTZ);
  -- Document store (signup uploads here before onboarding starts)
  CREATE TABLE IF NOT EXISTS documents (
    document_id TEXT PRIMARY KEY, application_id TEXT);
  -- KYC vendor side: one check per idempotency key we send
  CREATE TABLE IF NOT EXISTS kyc_requests (
    idempotency_key TEXT PRIMARY KEY, vendor_reference TEXT,
    risk_score INTEGER, flags TEXT, calls INTEGER DEFAULT 1);
  ALTER TABLE kyc_requests ADD COLUMN IF NOT EXISTS workflow_id TEXT;
  ALTER TABLE kyc_requests ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ DEFAULT now();
  ALTER TABLE kyc_requests ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
  -- Demo control: is the fake KYC vendor up? (shared by every worker pod)
  CREATE TABLE IF NOT EXISTS vendor_status (
    id INTEGER PRIMARY KEY CHECK (id = 1), down BOOLEAN NOT NULL);
  INSERT INTO vendor_status (id, down) VALUES (1, false) ON CONFLICT DO NOTHING;
  -- Compliance review queue (what the reviewer UI reads)
  CREATE TABLE IF NOT EXISTS review_queue (
    application_id TEXT PRIMARY KEY, workflow_id TEXT, reason TEXT,
    priority TEXT, created_at TIMESTAMPTZ);
  -- Account service
  CREATE TABLE IF NOT EXISTS accounts (
    application_id TEXT PRIMARY KEY, account_id TEXT, created_at TIMESTAMPTZ);
  -- Policy values (data, not code)
  CREATE TABLE IF NOT EXISTS policy (
    id INTEGER PRIMARY KEY CHECK (id = 1), version TEXT, review_threshold INTEGER);
  INSERT INTO policy (id, version, review_threshold) VALUES (1, '2026-11-v1', 40)
    ON CONFLICT DO NOTHING;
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

  async vendorIsDown(): Promise<boolean> {
    const [row] = await this.query<{ down: boolean }>('SELECT down FROM vendor_status WHERE id = 1');
    return row?.down ?? false;
  }

  /** Mock vendor finishes the check it holds for a workflow. Returns its check ID. */
  async completeKycCheck(workflowId: string): Promise<string | undefined> {
    const [row] = await this.query<{ vendor_reference: string }>(
      'UPDATE kyc_requests SET completed_at = COALESCE(completed_at, now()) WHERE workflow_id = $1 RETURNING vendor_reference',
      [workflowId],
    );
    return row?.vendor_reference;
  }

  async setVendorDown(down: boolean) {
    await this.query('UPDATE vendor_status SET down = $1 WHERE id = 1', [down]);
  }

  /** What the signup service does before it asks Temporal to start onboarding. */
  async uploadDocuments(applicationId: string, documentIds: string[]) {
    for (const id of documentIds) {
      await this.query(
        'INSERT INTO documents (document_id, application_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, applicationId],
      );
    }
  }

  async setPolicy(version: string, reviewThreshold: number) {
    await this.query('UPDATE policy SET version = $1, review_threshold = $2 WHERE id = 1', [version, reviewThreshold]);
  }

  async count(table: 'documents' | 'accounts' | 'audit_log' | 'review_queue', applicationId: string): Promise<number> {
    const [row] = await this.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table} WHERE application_id = $1`, [
      applicationId,
    ]);
    return Number(row.n);
  }

  close() {
    return this.pool.end();
  }
}
