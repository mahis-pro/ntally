import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const r = await pool.query(
  "SELECT column_name FROM information_schema.columns WHERE table_name='products' AND table_schema='public' ORDER BY ordinal_position"
);
console.log("products columns:", r.rows.map((row: any) => row.column_name).join(", "));
const idx = await pool.query(
  "SELECT indexname, indexdef FROM pg_indexes WHERE tablename='products' AND schemaname='public'"
);
console.log("products indexes:", JSON.stringify(idx.rows, null, 2));
// Check sales columns
const s = await pool.query(
  "SELECT column_name FROM information_schema.columns WHERE table_name='sales' AND table_schema='public' ORDER BY ordinal_position"
);
console.log("sales columns:", s.rows.map((row: any) => row.column_name).join(", "));
// Check credit_ledger columns
const cl = await pool.query(
  "SELECT column_name FROM information_schema.columns WHERE table_name='credit_ledger' AND table_schema='public' ORDER BY ordinal_position"
);
console.log("credit_ledger columns:", cl.rows.map((row: any) => row.column_name).join(", "));
await pool.end();
