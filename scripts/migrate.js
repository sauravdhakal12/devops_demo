import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const MIGRATIONS_DIR = path.resolve("migrations");
const client = new pg.Client({ connectionString: DATABASE_URL });

try {
  await client.connect();

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedRes = await client.query("SELECT filename FROM schema_migrations");
  const applied = new Set(appliedRes.rows.map((r) => r.filename));

  const files = (await fs.readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`[skip] ${file} (already applied)`);
      continue;
    }

    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    console.log(`[apply] ${file}`);

    await client.query("BEGIN");
    try {
      // Fail fast instead of blocking production queries if a table is locked.
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`[done] ${file}`);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }

  console.log("Migrations complete.");
} catch (err) {
  console.error("Migration failed:", err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
