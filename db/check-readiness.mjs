// Explicit development connection only. Never load .env.local or run migrations.
import { readFileSync, readdirSync } from 'node:fs';
import { Pool } from '@neondatabase/serverless';

const url = process.env.ERP_DEV_URL;
if (!url || !/^ep-still-base-be03gl5x(?:-pooler)?\.[\w.-]+\.neon\.tech$/.test(new URL(url).hostname)) {
  console.error('Set ERP_DEV_URL to the verified dev-v4-hardening endpoint.');
  process.exit(1);
}
const pool = new Pool({ connectionString: url });
const local = path => new URL(path, import.meta.url);
const files = readdirSync(local('./migrations/')).filter(f => f.endsWith('.sql')).sort();
const report = {};
async function audit(client, file, expected) {
  const sql = readFileSync(local('./diagnostics/' + file), 'utf8');
  // Run the existing diagnostics as a single batch in the read-only snapshot.
  const results = await client.query(sql);
  if (!Array.isArray(results) || results.length !== expected) throw Error('Unexpected diagnostic result count');
  return results.map(r => Number(r.rows[0]?.legacy_active_refresh_tokens ?? r.rowCount));
}

async function check() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '60s'");
    const applied = (await client.query('SELECT filename FROM schema_migrations')).rows.map(r => r.filename);
    report.pending = files.filter(f => !applied.includes(f));
    report.unknown = applied.filter(f => f !== '__legacy_snapshot_migrated_v1' && !files.includes(f));
    const schema = await client.query(`
      SELECT to_regclass('public.purchase_cost_allocations') IS NOT NULL AS allocations,
             to_regclass('public.idx_pca_biz_outbound_doc') IS NOT NULL AS outbound_index,
             to_regclass('public.idx_pca_biz_purchase_item') IS NOT NULL AS purchase_index,
             to_regclass('public.idx_gst_compliance_active_op_key') IS NOT NULL AS gst_lock,
             (SELECT count(*) = 3 FROM information_schema.columns WHERE table_schema='public'
               AND table_name='gst_compliance_records' AND column_name IN ('operation_key','entry_date','cewb_no')) AS gst_columns,
             (SELECT count(*) = 2 FROM information_schema.columns WHERE table_schema='public'
               AND table_name='document_lines' AND column_name IN ('is_fixed_rate','allocated_accrual')) AS line_values`);
    report.missing = Object.keys(schema.rows[0]).filter(k => !schema.rows[0][k]);
    const counts = await audit(client, 'preflight_audit.sql', 14);
    // Check 14 lists variance candidates. P1 reconciles their accounting effects.
    report.varianceCandidates = counts.pop();
    report.preflightFindings = Object.fromEntries(counts.map((n,i) => [i+1,n]).filter(([,n]) => n));
    report.allocationChecks = schema.rows[0].allocations
      ? await audit(client, 'post_016_allocation_audit.sql', 5) : null;
    report.unlinkedGoodsNotes = Number((await client.query(`
      SELECT count(DISTINCT d.id) AS n FROM documents d JOIN document_lines l ON l.document_id=d.id
      WHERE d.doc_type IN ('credit_note','debit_note') AND d.status='posted' AND l.item_id IS NOT NULL
        AND (d.source_doc_kind IS DISTINCT FROM 'return' OR d.source_doc_id IS NULL OR l.source_line_id IS NULL)`)).rows[0].n);
    console.log(JSON.stringify(report, null, 2));
    if (report.pending.length || report.unknown.length || report.missing.length ||
        Object.keys(report.preflightFindings).length || report.allocationChecks?.some(Boolean) ||
        report.unlinkedGoodsNotes) process.exitCode = 2;
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}
check().catch(e => {
  console.error('Readiness check failed', e.code ?? e.name);
  process.exitCode = 1;
}).finally(() => pool.end());
