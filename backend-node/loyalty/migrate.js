const fs = require("fs");
const path = require("path");

const MIGRATIONS_DIR = path.join(__dirname, "sql");
const STATEMENT_SEPARATOR = /^-- @@\s*$/m;

function splitStatements(sql) {
  return sql
    .split(STATEMENT_SEPARATOR)
    .map(chunk => chunk.split(/\r?\n/).filter(line => !line.trim().startsWith("--")).join("\n").trim())
    .filter(Boolean);
}

// Aplica en orden los archivos sql/NNN_*.sql que aún no figuran en loyalty_schema_migrations.
async function runMigrations(pool, directory = MIGRATIONS_DIR) {
  const conn = await pool.getConnection();
  const applied = [];
  try {
    await conn.query(
      "CREATE TABLE IF NOT EXISTS loyalty_schema_migrations (version VARCHAR(100) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB"
    );
    const [rows] = await conn.query("SELECT version FROM loyalty_schema_migrations");
    const done = new Set(rows.map(row => row.version));
    const files = fs.readdirSync(directory).filter(name => /^\d+_.+\.sql$/.test(name)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      for (const statement of splitStatements(fs.readFileSync(path.join(directory, file), "utf8"))) {
        await conn.query(statement);
      }
      await conn.query("INSERT INTO loyalty_schema_migrations (version) VALUES (?)", [file]);
      applied.push(file);
    }
    return applied;
  } finally {
    conn.release();
  }
}

module.exports = { runMigrations, splitStatements };
