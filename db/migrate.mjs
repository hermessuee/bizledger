import fs from 'fs';
import path from 'path';
import { Pool } from '@neondatabase/serverless';

// Never silently select a production branch from a developer's local defaults.
const explicitTarget = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
const envPath = path.resolve(process.cwd(), '.env.local');
if (!explicitTarget && fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const idx = trimmed.indexOf('=');
      if (idx !== -1) {
        const key = trimmed.slice(0, idx).trim();
        let val = trimmed.slice(idx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
}

const dbUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
const isProduction = dbUrl && /^ep-flat-term-betxfq9o(?:-pooler)?\./.test(new URL(dbUrl).hostname);
if ((isProduction && !process.env.MIGRATION_DATABASE_URL) ||
    (!explicitTarget && dbUrl && (process.env.NEON_BRANCH !== 'dev-v4-hardening' ||
    !new URL(dbUrl).hostname.startsWith('ep-still-base-be03gl5x.')))) {
  console.error('Refusing implicit database target. Set MIGRATION_DATABASE_URL explicitly after verifying the target branch.');
  process.exit(1);
}
if (!dbUrl) {
  console.error('ERROR: MIGRATION_DATABASE_URL or DATABASE_URL must be set');
  process.exit(1);
}

const pool = new Pool({
  connectionString: dbUrl,
});
pool.on('error', (err) => {
  console.error('Neon Pool background error:', err);
});

async function migrateSnapshotToRelational(txClient) {
  const tableCheck = await txClient.query(`
    SELECT to_regclass('public.system_store_snapshot') IS NOT NULL AS exists
  `);
  if (!tableCheck.rows[0]?.exists) return;

  const snapRes = await txClient.query(
    `SELECT data FROM system_store_snapshot WHERE key = 'app_state'`
  );
  if (!snapRes.rows.length || !snapRes.rows[0].data) return;

  const snap = snapRes.rows[0].data;
  console.log('Migrating system_store_snapshot data safely into relational PostgreSQL tables...');

  // 1. Businesses
  for (const b of snap.businesses || []) {
    await txClient.query(
      `INSERT INTO businesses (id, name, gstin, state_code, address, currency, fy_start_month, settings, status, enabled_menus, locked_until_date, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, COALESCE($12::timestamptz, now()))
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         gstin = EXCLUDED.gstin,
         state_code = EXCLUDED.state_code,
         address = EXCLUDED.address,
         currency = EXCLUDED.currency,
         fy_start_month = EXCLUDED.fy_start_month,
         settings = EXCLUDED.settings,
         status = EXCLUDED.status,
         enabled_menus = EXCLUDED.enabled_menus,
         locked_until_date = COALESCE(businesses.locked_until_date, EXCLUDED.locked_until_date)`,
      [
        b.id,
        b.name,
        b.gstin || null,
        b.stateCode || null,
        b.address || null,
        b.currency || 'INR',
        b.fyStartMonth || 4,
        JSON.stringify(b.settings || {}),
        b.status || 'active',
        JSON.stringify(b.enabledMenus || []),
        b.lockedUntilDate || null,
        b.createdAt || null,
      ]
    );
  }

  // 2. Users
  for (const u of snap.users || []) {
    const bizId = u.businessId && u.businessId !== 'all' ? u.businessId : null;
    await txClient.query(
      `INSERT INTO users (id, business_id, name, email, username, password_hash, role, is_active, must_change_password, failed_attempts, locked_until, last_login_at, permissions, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, COALESCE($14::timestamptz, now()))
       ON CONFLICT (id) DO UPDATE SET
         business_id = EXCLUDED.business_id,
         name = EXCLUDED.name,
         email = EXCLUDED.email,
         username = EXCLUDED.username,
         password_hash = EXCLUDED.password_hash,
         role = EXCLUDED.role,
         is_active = EXCLUDED.is_active,
         must_change_password = EXCLUDED.must_change_password,
         permissions = EXCLUDED.permissions`,
      [
        u.id,
        bizId,
        u.name,
        u.email,
        u.username,
        u.passwordHash,
        u.role,
        u.isActive !== false,
        Boolean(u.mustChangePassword),
        u.failedAttempts || 0,
        u.lockedUntil || null,
        u.lastLoginAt || null,
        JSON.stringify(u.permissions || {}),
        u.createdAt || null,
      ]
    );
  }

  // 3. Accounts
  for (const a of snap.accounts || []) {
    await txClient.query(
      `INSERT INTO accounts (id, business_id, code, name, type, parent_id, is_system, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         is_active = EXCLUDED.is_active`,
      [a.id, a.businessId, a.code, a.name, a.type, a.parentId || null, Boolean(a.isSystem), a.isActive !== false]
    );
  }

  // 4. Parties
  const validPartyIds = new Set();
  for (const p of snap.parties || []) {
    validPartyIds.add(p.id);
    await txClient.query(
      `INSERT INTO parties (
         id, business_id, kind, name, gstin, phone, email, address, credit_days, opening_balance, is_active,
         distributor_code, distributor_name, retailer_code, address_1, mobile_number, latitude, longitude,
         gst_no, tin_location_name, pan_no, dl_number, dl_expiry_date, discount_percentage
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         kind = EXCLUDED.kind,
         gstin = EXCLUDED.gstin,
         phone = EXCLUDED.phone,
         email = EXCLUDED.email,
         address = EXCLUDED.address,
         credit_days = EXCLUDED.credit_days,
         opening_balance = EXCLUDED.opening_balance,
         is_active = EXCLUDED.is_active,
         distributor_code = EXCLUDED.distributor_code,
         distributor_name = EXCLUDED.distributor_name,
         retailer_code = EXCLUDED.retailer_code,
         address_1 = EXCLUDED.address_1,
         mobile_number = EXCLUDED.mobile_number,
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         gst_no = EXCLUDED.gst_no,
         tin_location_name = EXCLUDED.tin_location_name,
         pan_no = EXCLUDED.pan_no,
         dl_number = EXCLUDED.dl_number,
         dl_expiry_date = EXCLUDED.dl_expiry_date,
         discount_percentage = EXCLUDED.discount_percentage`,
      [
        p.id,
        p.businessId,
        p.kind || 'customer',
        p.name,
        p.gstin || p.gstNo || null,
        p.phone || p.mobileNumber || null,
        p.email || null,
        p.address || p.address1 || null,
        p.creditDays || 0,
        Math.round(Number(p.openingBalance || 0)),
        p.isActive !== false,
        p.distributorCode || null,
        p.distributorName || null,
        p.retailerCode || null,
        p.address1 || p.address || null,
        p.mobileNumber || p.phone || null,
        p.latitude || null,
        p.longitude || null,
        p.gstNo || p.gstin || null,
        p.tinLocationName || null,
        p.panNo || null,
        p.dlNumber || null,
        p.dlExpiryDate || null,
        Number(p.discountPercentage || 0),
      ]
    );
  }

  // 5. Items
  const validItemIds = new Set();
  for (const it of snap.items || []) {
    validItemIds.add(it.id);
    await txClient.query(
      `INSERT INTO items (
         id, business_id, name, hsn_sac, unit, sale_price, purchase_price, gst_rate, track_stock, stock_qty,
         company, category, sku_code, sku_name, product_batch, mrp, rlp, upc, hsn_code, expiry_date, ean_code,
         discount_percentage, is_active
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         hsn_sac = EXCLUDED.hsn_sac,
         unit = EXCLUDED.unit,
         sale_price = EXCLUDED.sale_price,
         purchase_price = EXCLUDED.purchase_price,
         gst_rate = EXCLUDED.gst_rate,
         track_stock = EXCLUDED.track_stock,
         stock_qty = EXCLUDED.stock_qty,
         company = EXCLUDED.company,
         category = EXCLUDED.category,
         sku_code = EXCLUDED.sku_code,
         sku_name = EXCLUDED.sku_name,
         product_batch = EXCLUDED.product_batch,
         mrp = EXCLUDED.mrp,
         rlp = EXCLUDED.rlp,
         upc = EXCLUDED.upc,
         hsn_code = EXCLUDED.hsn_code,
         expiry_date = EXCLUDED.expiry_date,
         ean_code = EXCLUDED.ean_code,
         discount_percentage = EXCLUDED.discount_percentage,
         is_active = EXCLUDED.is_active`,
      [
        it.id,
        it.businessId,
        it.name,
        it.hsnSac || it.hsnCode || null,
        it.unit || 'PCS',
        Math.round(Number(it.salePrice || 0)),
        Math.round(Number(it.purchasePrice || 0)),
        Number(it.gstRate || 0),
        Boolean(it.trackStock),
        Number(it.stockQty || 0),
        it.company || null,
        it.category || null,
        it.skuCode || null,
        it.skuName || it.name,
        it.productBatch || null,
        it.mrp !== null && it.mrp !== undefined ? Math.round(Number(it.mrp)) : null,
        it.rlp !== null && it.rlp !== undefined ? Math.round(Number(it.rlp)) : null,
        it.upc || null,
        it.hsnCode || it.hsnSac || null,
        it.expiryDate || null,
        it.eanCode || null,
        Number(it.discountPercentage || 0),
        it.isActive !== false,
      ]
    );
  }

  // Helper: ensure any historical deleted party referenced by an existing document/journal/cheque/payment is preserved as inactive archive
  const ensurePartyExists = async (partyId, businessId, fallbackName) => {
    if (!partyId || validPartyIds.has(partyId)) return;
    await txClient.query(
      `INSERT INTO parties (id, business_id, kind, name, is_active)
       VALUES ($1, $2, 'customer', $3, false)
       ON CONFLICT (id) DO NOTHING`,
      [partyId, businessId, fallbackName || '[Archived Party]']
    );
    validPartyIds.add(partyId);
  };

  // 6. Journal Entries & Lines (insert entries before documents because documents.entry_id references journal_entries)
  for (const je of snap.journalEntries || []) {
    await txClient.query(
      `INSERT INTO journal_entries (id, business_id, entry_no, entry_date, narration, source_type, source_id, is_void, is_reversed, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz, now()))
       ON CONFLICT (id) DO UPDATE SET
         is_void = EXCLUDED.is_void,
         is_reversed = EXCLUDED.is_reversed`,
      [
        je.id,
        je.businessId,
        je.entryNo,
        je.entryDate,
        je.narration || null,
        je.sourceType || null,
        je.sourceId || null,
        Boolean(je.isVoid),
        Boolean(je.isReversed),
        null, // avoid FK failure if created_by user was removed
        je.createdAt || null,
      ]
    );

    for (const jl of je.lines || []) {
      if (jl.partyId) {
        await ensurePartyExists(jl.partyId, je.businessId, '[Archived Party]');
      }
      await txClient.query(
        `INSERT INTO journal_lines (id, entry_id, account_id, party_id, debit, credit)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO NOTHING`,
        [
          jl.id,
          je.id,
          jl.accountId,
          jl.partyId || null,
          Math.round(Number(jl.debit || 0)),
          Math.round(Number(jl.credit || 0)),
        ]
      );
    }
  }

  // 7. Documents & Lines
  for (const doc of snap.documents || []) {
    await ensurePartyExists(doc.partyId, doc.businessId, doc.partyName || '[Archived Party]');
    await txClient.query(
      `INSERT INTO documents (id, business_id, doc_type, doc_no, doc_date, due_date, party_id, place_of_supply, subtotal, tax_total, round_off, total, paid_amount, status, entry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (id) DO UPDATE SET
         paid_amount = EXCLUDED.paid_amount,
         status = EXCLUDED.status,
         entry_id = EXCLUDED.entry_id`,
      [
        doc.id,
        doc.businessId,
        doc.docType,
        doc.docNo,
        doc.docDate,
        doc.dueDate || null,
        doc.partyId,
        doc.placeOfSupply || '32',
        Math.round(Number(doc.subtotal || 0)),
        Math.round(Number(doc.taxTotal || 0)),
        Math.round(Number(doc.roundOff || 0)),
        Math.round(Number(doc.total || 0)),
        Math.round(Number(doc.paidAmount || 0)),
        doc.status || 'draft',
        doc.entryId || null,
      ]
    );

    for (const l of doc.lines || []) {
      const safeItemId = l.itemId && validItemIds.has(l.itemId) ? l.itemId : null;
      await txClient.query(
        `INSERT INTO document_lines (id, document_id, item_id, description, hsn_sac, qty, unit, rate, discount, discount_percent, gst_rate, cgst, sgst, igst, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (id) DO NOTHING`,
        [
          l.id,
          doc.id,
          safeItemId,
          l.description || '',
          l.hsnSac || null,
          Number(l.qty || 0),
          l.unit || 'PCS',
          Math.round(Number(l.rate || 0)),
          Math.round(Number(l.discount || 0)),
          Number(l.discountPercent || 0),
          Number(l.gstRate || 0),
          Math.round(Number(l.cgst || 0)),
          Math.round(Number(l.sgst || 0)),
          Math.round(Number(l.igst || 0)),
          Math.round(Number(l.lineTotal || 0)),
        ]
      );
    }
  }

  // 8. Cheques
  for (const ch of snap.cheques || []) {
    await ensurePartyExists(ch.partyId, ch.businessId, ch.partyName || '[Archived Party]');
    await txClient.query(
      `INSERT INTO cheques (id, business_id, direction, party_id, cheque_no, bank_name, branch, bank_account_id, amount, cheque_date, txn_date, status, bounce_reason, bank_charges, snoozed_until, remarks, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,COALESCE($17::timestamptz, now()))
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         bounce_reason = EXCLUDED.bounce_reason,
         snoozed_until = EXCLUDED.snoozed_until`,
      [
        ch.id,
        ch.businessId,
        ch.direction,
        ch.partyId,
        ch.chequeNo,
        ch.bankName || null,
        ch.branch || null,
        ch.bankAccountId || null,
        Math.round(Number(ch.amount || 0)),
        ch.chequeDate,
        ch.txnDate || ch.chequeDate,
        ch.status || 'pending',
        ch.bounceReason || null,
        Math.round(Number(ch.bankCharges || 0)),
        ch.snoozedUntil || null,
        ch.remarks || null,
        ch.createdAt || null,
      ]
    );
  }

  // 9. Payments & Allocations
  for (const pay of snap.payments || []) {
    await ensurePartyExists(pay.partyId, pay.businessId, '[Archived Party]');
    await txClient.query(
      `INSERT INTO payments_received_paid (id, business_id, kind, party_id, pay_date, mode, bank_account_id, cheque_id, amount, reference, entry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO NOTHING`,
      [
        pay.id,
        pay.businessId,
        pay.kind,
        pay.partyId,
        pay.payDate,
        pay.mode,
        pay.bankAccountId || null,
        pay.chequeId || null,
        Math.round(Number(pay.amount || 0)),
        pay.reference || null,
        pay.entryId || null,
      ]
    );
    for (const al of pay.allocations || []) {
      await txClient.query(
        `INSERT INTO payment_allocations (payment_id, document_id, amount)
         VALUES ($1,$2,$3)
         ON CONFLICT (payment_id, document_id) DO NOTHING`,
        [pay.id, al.documentId, Math.round(Number(al.amount || 0))]
      );
    }
  }

  // 10. Audit Logs (append-only seed if table empty)
  const auditCount = await txClient.query('SELECT count(*)::int AS cnt FROM audit_log');
  if ((auditCount.rows[0]?.cnt || 0) === 0 && Array.isArray(snap.auditLogs)) {
    const ordered = [...snap.auditLogs].reverse();
    for (const log of ordered) {
      await txClient.query(
        `INSERT INTO audit_log (business_id, user_id, action, entity, entity_id, details, ip, created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,COALESCE($8::timestamptz, now()))`,
        [
          log.businessId && log.businessId !== 'all' ? log.businessId : null,
          log.userId || null,
          log.action,
          log.entity || null,
          log.entityId ? String(log.entityId) : null,
          log.details ? JSON.stringify(log.details) : null,
          log.ip || null,
          log.createdAt || null,
        ]
      );
    }
  }

  console.log('✓ Snapshot data migrated cleanly into relational tables');
}

async function runMigrations() {
  console.log('Connecting to Neon Lakebase Postgres via WebSocket/TLS (port 443)...');
  const client = await pool.connect();
  client.on('error', (err) => {
    console.error('Migration client error:', err);
  });
  try {
    console.log('✓ Connected successfully');

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const migrationsDir = path.resolve(process.cwd(), 'db/migrations');
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    const applied = new Set((await client.query('SELECT filename FROM schema_migrations')).rows.map(row => row.filename));

    for (const file of files) {
      if (applied.has(file)) continue;
      await client.query('BEGIN');
      try {
        // Recheck under a transaction lock so concurrent runners cannot both apply a file.
        await client.query("SET LOCAL lock_timeout = '10s'");
        await client.query('LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE');
        const check = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
        if (check.rows.length > 0) {
          await client.query('COMMIT');
          console.log(`- Skipping already applied migration: ${file}`);
          continue;
        }
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        console.log(`Applying ${file}...`);
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`✓ ${file} applied successfully`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    // Safely migrate any legacy system_store_snapshot data ONCE into relational tables (only if DB isn't already populated)
    const snapDoneCheck = await client.query(
      `SELECT 1 FROM schema_migrations WHERE filename = '__legacy_snapshot_migrated_v1'`
    );
    if (snapDoneCheck.rows.length === 0) {
      const bizExists = await client.query(`SELECT 1 FROM businesses LIMIT 1`);
      await client.query('BEGIN');
      try {
        if (bizExists.rows.length === 0) {
          await migrateSnapshotToRelational(client);
        } else {
          console.log('- Existing live businesses detected; marking legacy snapshot migration complete without overwriting.');
        }
        await client.query(
          `INSERT INTO schema_migrations (filename) VALUES ('__legacy_snapshot_migrated_v1') ON CONFLICT (filename) DO NOTHING`
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    } else {
      console.log('- Skipping legacy snapshot migration (already completed)');
    }

    // Verify row counts
    const counts = await client.query(`
      SELECT 'businesses' AS tbl, count(*)::int AS cnt FROM businesses
      UNION ALL SELECT 'users', count(*)::int FROM users
      UNION ALL SELECT 'parties', count(*)::int FROM parties
      UNION ALL SELECT 'items', count(*)::int FROM items
      UNION ALL SELECT 'documents', count(*)::int FROM documents
      UNION ALL SELECT 'journal_entries', count(*)::int FROM journal_entries
      UNION ALL SELECT 'audit_log', count(*)::int FROM audit_log
    `);
    console.log('✓ Relational verification counts:', counts.rows);
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations().catch(async (err) => {
  console.error('Migration failed:', err);
  await pool.end().catch(() => {});
  process.exit(1);
});
