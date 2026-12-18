/**
 * Task 10.1 demo verification — query the live Supabase Postgres project
 * directly and report the demo sale row, product count and stock change.
 * Run: npx tsx scripts/supabaseVerify.ts
 */
import pg from "pg";

const url =
  process.env.DATABASE_URL ??
  "postgresql://postgres.ndcofskkskwjnurfiloh:XW_u6%3FW%2Fyb%2BPes%3F@aws-1-eu-west-1.pooler.supabase.com:5432/postgres";

const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 15_000 });

const q = async (name: string, sql: string) => {
  const res = await pool.query(sql);
  console.log(`\n=== ${name} ===`);
  console.table(res.rows);
  return res.rows;
};

try {
  await q("merchant (public schema)", "SELECT id, name, shop_name, phone_number FROM public.merchants");
  await q("product count", "SELECT COUNT(*) AS products FROM public.products");
  await q(
    "demo sale rows",
    `SELECT s.id, s.payment_type, s.total_ngn, s.created_at, si.qty, si.unit_price_ngn, si.line_total_ngn, p.sku_code
     FROM public.sales s
     JOIN public.sale_items si ON si.sale_id = s.id
     JOIN public.products p ON p.id = si.product_id
     ORDER BY s.id DESC`,
  );
  await q(
    "RICE-PAINT after sale (expected 16)",
    "SELECT sku_code, stock_qty, reorder_threshold, low_stock_alerted FROM public.products WHERE sku_code = 'RICE-PAINT'",
  );
  await q("sales table total", "SELECT COUNT(*) AS sales FROM public.sales");
  await q("chat session state", "SELECT phone_number, current_step FROM public.chat_sessions");
} finally {
  await pool.end();
}
