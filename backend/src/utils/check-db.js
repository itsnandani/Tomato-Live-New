/**
 * Safe read-only PostgreSQL connectivity & schema checker.
 * Prints database version, SSL state, table list, and row counts (never prints credentials).
 */
const config = require('../config/env');
const { query, closePool } = require('../config/db');

function describeHost(urlStr) {
  try {
    const parsed = new URL(urlStr);
    return `${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`;
  } catch {
    return '(unparseable URL)';
  }
}

async function checkDatabase() {
  console.log(`Checking PostgreSQL: ${describeHost(config.db.url)}`);
  console.log(`SSL enabled: ${config.db.ssl} | Connect timeout: ${config.db.connectTimeoutMs}ms`);

  const ver = await query('SELECT version() AS version, current_database() AS db_name');
  console.log(`Connected DB: ${ver.rows[0].db_name}`);
  console.log(`Server: ${ver.rows[0].version.split(',')[0]}`);

  const tablesRes = await query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC`
  );

  if (tablesRes.rowCount === 0) {
    console.log('Tables: (none yet — run `npm run migrate` after approval)');
  } else {
    console.log(`Tables (${tablesRes.rowCount}): ${tablesRes.rows.map((r) => r.table_name).join(', ')}`);
  }

  const migExists = tablesRes.rows.some((r) => r.table_name === 'schema_migrations');
  if (migExists) {
    const migRes = await query('SELECT filename, applied_at FROM schema_migrations ORDER BY applied_at ASC');
    console.log(`Applied migrations: ${migRes.rows.map((r) => r.filename).join(', ') || '(none)'}`);
  }
}

checkDatabase()
  .then(() => closePool())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Database check failed:', err.message);
    console.error('\nNeon troubleshooting tips:');
    console.error('  1. Wake up suspended Neon compute in the Neon Console (free tier sleeps after idle).');
    console.error('  2. Ensure DATABASE_URL includes ?sslmode=require (use the direct URL for migrations, pooled for runtime).');
    console.error('  3. Verify the password and database name match your Neon project.');
    console.error('  4. Increase PG_CONNECT_TIMEOUT_MS=20000 if cold-start takes longer.');
    closePool().finally(() => process.exit(1));
  });
