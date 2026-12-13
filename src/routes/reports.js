const express = require("express");
const db = require("../db");
const { auth, requireFeature } = require("../middleware");
const { tierHasFeature } = require("../entitlements");

const router = express.Router();
router.use(auth);
router.use(requireFeature("reports"));

const range = (req) => ({
  from: req.query.from || "0000-01-01",
  to: req.query.to || "9999-12-31",
});

/** RP-01 Purchase Register (filter by date + vendor). */
router.get("/purchase-register", (req, res) => {
  const { from, to } = range(req);
  let sql = `SELECT p.doc_no, p.doc_type, p.doc_date, v.name AS vendor, p.status, p.subtotal, p.tax_total, p.grand_total, p.paid,
                    CASE WHEN p.status='confirmed' AND p.doc_type='purchase' THEN ROUND(MAX(p.grand_total - p.paid, 0), 2) ELSE 0 END AS balance
             FROM purchases p JOIN vendors v ON v.id=p.vendor_id
             WHERE p.tenant_id=? AND p.doc_date BETWEEN ? AND ?`;
  const params = [req.tenant.id, from, to];
  if (req.query.vendor_id) { sql += " AND p.vendor_id=?"; params.push(req.query.vendor_id); }
  sql += " ORDER BY p.doc_date";
  res.json(db.prepare(sql).all(...params));
});

/** RP-02 Sales Register (filter by date + customer). */
router.get("/sales-register", (req, res) => {
  const { from, to } = range(req);
  let sql = `SELECT s.doc_no, s.doc_type, s.doc_date, c.name AS customer, s.status, s.subtotal, s.tax_total, s.grand_total, s.received,
                    CASE WHEN s.status='confirmed' AND s.doc_type='sale' THEN ROUND(MAX(s.grand_total - s.received, 0), 2) ELSE 0 END AS balance
             FROM sales s JOIN customers c ON c.id=s.customer_id
             WHERE s.tenant_id=? AND s.doc_date BETWEEN ? AND ?`;
  const params = [req.tenant.id, from, to];
  if (req.query.customer_id) { sql += " AND s.customer_id=?"; params.push(req.query.customer_id); }
  sql += " ORDER BY s.doc_date";
  res.json(db.prepare(sql).all(...params));
});

/** RP-03 Stock Summary — qty & valuation per item. */
router.get("/stock-summary", (req, res) => {
  res.json(
    db.prepare(
      `SELECT id, sku, name, uom, stock_qty, cost_price,
              ROUND(stock_qty * cost_price, 2) AS valuation,
              reorder_lvl, (stock_qty <= reorder_lvl) AS low_stock
       FROM items WHERE tenant_id=? ORDER BY name`
    ).all(req.tenant.id)
  );
});

/** RP-04 Stock Movement / Ledger per item over a date range. */
router.get("/stock-movement", (req, res) => {
  const { from, to } = range(req);
  let sql = `SELECT m.created_at, i.sku, i.name AS item, m.qty_delta, m.reason, m.note
             FROM stock_movements m JOIN items i ON i.id=m.item_id
             WHERE m.tenant_id=? AND date(m.created_at) BETWEEN ? AND ?`;
  const params = [req.tenant.id, from, to];
  if (req.query.item_id) { sql += " AND m.item_id=?"; params.push(req.query.item_id); }
  sql += " ORDER BY m.created_at DESC, m.id DESC";
  res.json(db.prepare(sql).all(...params));
});

/** RP-05 Profit Estimate — sales value vs COGS over a period. */
router.get("/profit-estimate", (req, res) => {
  const { from, to } = range(req);
  const row = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN doc_type='sale' THEN subtotal ELSE -subtotal END),0) AS sales_value,
       COALESCE(SUM(cogs),0) AS cost_value
     FROM sales WHERE tenant_id=? AND status='confirmed' AND doc_date BETWEEN ? AND ?`
  ).get(req.tenant.id, from, to);
  row.gross_profit = Math.round((row.sales_value - row.cost_value) * 100) / 100;
  row.margin_pct = row.sales_value ? Math.round((row.gross_profit / row.sales_value) * 1000) / 10 : 0;
  res.json(row);
});

/** RP-06 Receivables / Payables Outstanding. */
router.get("/outstanding", (req, res) => {
  const receivables = db.prepare(
    `SELECT c.name, SUM(s.grand_total - s.received) AS outstanding
     FROM sales s JOIN customers c ON c.id=s.customer_id
     WHERE s.tenant_id=? AND s.doc_type='sale' AND s.status='confirmed' GROUP BY c.id HAVING outstanding > 0 ORDER BY outstanding DESC`
  ).all(req.tenant.id);
  const payables = db.prepare(
    `SELECT v.name, SUM(p.grand_total - p.paid) AS outstanding
     FROM purchases p JOIN vendors v ON v.id=p.vendor_id
     WHERE p.tenant_id=? AND p.doc_type='purchase' AND p.status='confirmed' GROUP BY v.id HAVING outstanding > 0 ORDER BY outstanding DESC`
  ).all(req.tenant.id);
  res.json({ receivables, payables });
});

/** RP-07 Supplier Report By Item — net qty & value purchased per item, broken
 * down by supplier, over a date range. Returns net confirmed (return docs
 * subtracted). Optional ?vendor_id and ?item_id filters. */
router.get("/supplier-by-item", (req, res) => {
  const { from, to } = range(req);
  const sign = "(CASE WHEN p.doc_type='return' THEN -1 ELSE 1 END)";
  let sql = `SELECT i.name AS item, i.sku, v.name AS vendor,
                    ROUND(SUM(${sign} * pl.qty), 3)        AS qty,
                    ROUND(SUM(${sign} * pl.line_total) /
                          NULLIF(SUM(${sign} * pl.qty), 0), 2) AS avg_price,
                    ROUND(SUM(${sign} * pl.line_total), 2)  AS value,
                    MAX(p.doc_date)                         AS last_purchase
             FROM purchase_lines pl
             JOIN purchases p ON p.id = pl.purchase_id
             JOIN vendors v   ON v.id = p.vendor_id
             JOIN items i     ON i.id = pl.item_id
             WHERE p.tenant_id=? AND p.status='confirmed' AND p.doc_date BETWEEN ? AND ?`;
  const params = [req.tenant.id, from, to];
  if (req.query.vendor_id) { sql += " AND p.vendor_id=?"; params.push(req.query.vendor_id); }
  if (req.query.item_id) { sql += " AND pl.item_id=?"; params.push(req.query.item_id); }
  sql += " GROUP BY pl.item_id, p.vendor_id ORDER BY i.name, value DESC";
  res.json(db.prepare(sql).all(...params));
});

/** RP-08 Supplier Wise Outstanding — per-supplier payables snapshot.
 * Mirrors RP-06 payables (doc_type='purchase', outstanding = grand_total - paid)
 * so totals reconcile, enriched with bill count, totals & oldest unpaid date
 * (for aging). Point-in-time: ignores the date range. */
router.get("/supplier-outstanding", (req, res) => {
  res.json(
    db.prepare(
      `SELECT v.name AS vendor, v.phone,
              COUNT(*)                                  AS bills,
              ROUND(SUM(p.grand_total), 2)              AS total_billed,
              ROUND(SUM(p.paid), 2)                     AS paid,
              ROUND(SUM(p.grand_total - p.paid), 2)     AS outstanding,
              MIN(CASE WHEN p.grand_total > p.paid THEN p.doc_date END) AS oldest_unpaid
       FROM purchases p JOIN vendors v ON v.id = p.vendor_id
       WHERE p.tenant_id=? AND p.doc_type='purchase' AND p.status='confirmed'
       GROUP BY p.vendor_id HAVING outstanding > 0
       ORDER BY outstanding DESC`
    ).all(req.tenant.id)
  );
});

/** RP-09 Customer Wise Outstanding — per-customer receivables snapshot with
 * aging. Counts open invoices only (doc_type='sale', not cancelled, balance
 * due) so it reconciles with the Payments screen's open-bill list; each
 * invoice's balance falls into an aging bucket by days since doc_date.
 * Point-in-time: ignores the date range. */
router.get("/customer-outstanding", (req, res) => {
  const age = "CAST(julianday('now') - julianday(s.doc_date) AS INTEGER)";
  const bucket = (cond) => `ROUND(SUM(CASE WHEN ${cond} THEN s.grand_total - s.received ELSE 0 END), 2)`;
  res.json(
    db.prepare(
      `SELECT c.name AS customer, c.phone,
              COUNT(*)                                   AS bills,
              ROUND(SUM(s.grand_total), 2)               AS total_billed,
              ROUND(SUM(s.received), 2)                  AS received,
              ROUND(SUM(s.grand_total - s.received), 2)  AS outstanding,
              ${bucket(`${age} <= 30`)}                  AS "0-30",
              ${bucket(`${age} BETWEEN 31 AND 60`)}      AS "31-60",
              ${bucket(`${age} BETWEEN 61 AND 90`)}      AS "61-90",
              ${bucket(`${age} > 90`)}                   AS "90+",
              MIN(s.doc_date)                            AS oldest_unpaid
       FROM sales s JOIN customers c ON c.id = s.customer_id
       WHERE s.tenant_id=? AND s.doc_type='sale' AND s.status!='cancelled'
         AND s.grand_total > s.received
       GROUP BY s.customer_id
       ORDER BY outstanding DESC`
    ).all(req.tenant.id)
  );
});

/** RP-10 Bill Wise Profit — per-invoice gross profit over a date range.
 * Same basis as RP-05 so the rows sum to the Profit Estimate: revenue is the
 * subtotal (net of line discounts, ex-tax, sign-flipped for returns) and cost
 * is the stored cogs (already signed, negative on returns). Confirmed docs
 * only. Optional ?customer_id filter. */
router.get("/bill-profit", (req, res) => {
  const { from, to } = range(req);
  const sv = "(CASE WHEN s.doc_type='sale' THEN s.subtotal ELSE -s.subtotal END)";
  let sql = `SELECT s.doc_no, s.doc_type, s.doc_date, c.name AS customer,
                    ROUND(${sv}, 2)          AS sales_value,
                    ROUND(s.cogs, 2)         AS cost_value,
                    ROUND(${sv} - s.cogs, 2) AS gross_profit,
                    CASE WHEN s.subtotal != 0
                         THEN ROUND((${sv} - s.cogs) * 100.0 / ${sv}, 1)
                         ELSE 0 END          AS margin_pct
             FROM sales s JOIN customers c ON c.id=s.customer_id
             WHERE s.tenant_id=? AND s.status='confirmed' AND s.doc_date BETWEEN ? AND ?`;
  const params = [req.tenant.id, from, to];
  if (req.query.customer_id) { sql += " AND s.customer_id=?"; params.push(req.query.customer_id); }
  sql += " ORDER BY s.doc_date, s.id";
  res.json(db.prepare(sql).all(...params));
});

/** RP-11 Category Wise Profit — line-level rollup of confirmed sales by item
 * category over a date range (returns netted out). Line-level cost at sale time
 * isn't stored (only the bill's total cogs), so cost uses each item's current
 * weighted-average cost_price — an estimate that can drift from RP-05/RP-10
 * totals when purchase prices have changed since the sale. */
router.get("/category-profit", (req, res) => {
  const { from, to } = range(req);
  const sign = "(CASE WHEN s.doc_type='return' THEN -1 ELSE 1 END)";
  const rows = db.prepare(
    `SELECT COALESCE(NULLIF(i.category, ''), 'Uncategorized')            AS category,
            ROUND(SUM(${sign} * sl.qty), 3)                              AS qty_sold,
            ROUND(SUM(${sign} * sl.line_total), 2)                       AS sales_value,
            ROUND(SUM(${sign} * sl.qty * i.cost_price), 2)               AS cost_value,
            ROUND(SUM(${sign} * (sl.line_total - sl.qty * i.cost_price)), 2) AS gross_profit
     FROM sale_lines sl
     JOIN sales s ON s.id = sl.sale_id
     JOIN items i ON i.id = sl.item_id
     WHERE s.tenant_id=? AND s.status='confirmed' AND s.doc_date BETWEEN ? AND ?
     GROUP BY COALESCE(NULLIF(i.category, ''), 'Uncategorized')
     ORDER BY gross_profit DESC`
  ).all(req.tenant.id, from, to);
  rows.forEach((r) => { r.margin_pct = r.sales_value ? Math.round((r.gross_profit / r.sales_value) * 1000) / 10 : 0; });
  res.json(rows);
});

/** Dashboard rollup (powers the home screen KPIs + chart). */
/* ─────────────────────────── PARTY REPORTS ───────────────────────────
 * One place to see every party's trading: sales, purchases, both kinds of
 * returns, money in/out, gross profit and balance.
 *
 * Balances are ledger balances (they tie to Accounts Receivable / Payable):
 *   customer balance = sales − credit notes + refunds paid out − receipts
 *   supplier balance = purchases − debit notes + refunds received − payments
 * Receipts/payments come from the payments table, which holds both the money
 * taken at billing time and later Payment In / Out entries. Credit notes and
 * unallocated advances are therefore netted, unlike the open-invoice figure on
 * the Payments screen. Confirmed documents only (drafts/cancelled excluded).
 * Activity columns cover ?from..?to; balances are as of ?to.
 */
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const normName = (n) => String(n || "").trim().toLowerCase();

function partyRows(tenantId, from, to) {
  const docAgg = (table, partyCol, mainType) => db.prepare(
    `SELECT d.${partyCol} AS pid,
            SUM(CASE WHEN d.doc_date BETWEEN ? AND ? AND d.doc_type='${mainType}' THEN d.grand_total ELSE 0 END) AS main,
            SUM(CASE WHEN d.doc_date BETWEEN ? AND ? AND d.doc_type='return' THEN d.grand_total ELSE 0 END) AS ret,
            COUNT(CASE WHEN d.doc_date BETWEEN ? AND ? AND d.doc_type='${mainType}' THEN 1 END) AS docs,
            SUM(CASE WHEN d.doc_date <= ? THEN (CASE WHEN d.doc_type='${mainType}' THEN d.grand_total ELSE d.${table === "sales" ? "received" : "paid"} - d.grand_total END) ELSE 0 END) AS bal_docs,
            MAX(CASE WHEN d.doc_date <= ? THEN d.doc_date END) AS last_doc
            ${table === "sales" ? `,
            SUM(CASE WHEN d.doc_date BETWEEN ? AND ? THEN (CASE WHEN d.doc_type='sale' THEN d.subtotal ELSE -d.subtotal END) ELSE 0 END) AS sales_value,
            SUM(CASE WHEN d.doc_date BETWEEN ? AND ? THEN d.cogs ELSE 0 END) AS cogs` : ""}
       FROM ${table} d WHERE d.tenant_id=? AND d.status='confirmed' GROUP BY d.${partyCol}`
  ).all(...[from, to, from, to, from, to, to, to], ...(table === "sales" ? [from, to, from, to] : []), tenantId);
  const payAgg = (kind) => db.prepare(
    `SELECT party_id AS pid,
            SUM(CASE WHEN pay_date BETWEEN ? AND ? THEN amount ELSE 0 END) AS period,
            SUM(CASE WHEN pay_date <= ? THEN amount ELSE 0 END) AS asof,
            MAX(CASE WHEN pay_date <= ? THEN pay_date END) AS last_pay
       FROM payments WHERE tenant_id=? AND kind=? GROUP BY party_id`
  ).all(from, to, to, to, tenantId, kind);
  const byId = (rows) => new Map(rows.map((r) => [r.pid, r]));
  const sales = byId(docAgg("sales", "customer_id", "sale")), receipts = byId(payAgg("receipt"));
  const purch = byId(docAgg("purchases", "vendor_id", "purchase")), payments = byId(payAgg("payment"));

  const blank = () => ({ sales: 0, sales_returns: 0, received: 0, purchases: 0, purchase_returns: 0, paid: 0,
    sales_value: 0, cogs: 0, receivable: 0, payable: 0, invoices: 0, bills: 0, last: null });
  const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
  const out = [];
  const custByName = new Map();
  for (const c of db.prepare("SELECT id, name, phone FROM customers WHERE tenant_id=? ORDER BY name").all(tenantId)) {
    const sa = sales.get(c.id) || {}, rc = receipts.get(c.id) || {};
    const row = { ...blank(), name: c.name, phone: c.phone, cid: c.id, vid: null,
      sales: sa.main || 0, sales_returns: sa.ret || 0, invoices: sa.docs || 0, received: rc.period || 0,
      sales_value: sa.sales_value || 0, cogs: sa.cogs || 0,
      receivable: (sa.bal_docs || 0) - (rc.asof || 0), last: later(sa.last_doc, rc.last_pay) };
    out.push(row);
    const k = normName(c.name);
    custByName.set(k, custByName.has(k) ? null : row); // null = ambiguous name, never merge
  }
  const vendors = db.prepare("SELECT id, name, phone FROM vendors WHERE tenant_id=? ORDER BY name").all(tenantId);
  const vendorNames = new Map();
  for (const v of vendors) vendorNames.set(normName(v.name), (vendorNames.get(normName(v.name)) || 0) + 1);
  for (const v of vendors) {
    const pu = purch.get(v.id) || {}, pm = payments.get(v.id) || {};
    const fig = { purchases: pu.main || 0, purchase_returns: pu.ret || 0, bills: pu.docs || 0, paid: pm.period || 0,
      payable: (pu.bal_docs || 0) - (pm.asof || 0), last: later(pu.last_doc, pm.last_pay) };
    // A supplier who is also a customer (same name, one record each) shares one row.
    const twin = vendorNames.get(normName(v.name)) === 1 ? custByName.get(normName(v.name)) : null;
    if (twin && !twin.vid) { Object.assign(twin, fig, { vid: v.id, last: later(twin.last, fig.last), phone: twin.phone || v.phone }); continue; }
    out.push({ ...blank(), ...fig, name: v.name, phone: v.phone, cid: null, vid: v.id });
  }

  return out
    .filter((r) => r.sales || r.sales_returns || r.received || r.purchases || r.purchase_returns || r.paid
      || Math.abs(r.receivable) > 0.005 || Math.abs(r.payable) > 0.005)
    .map((r) => {
      const gp = r.sales_value - r.cogs, net = r.receivable - r.payable;
      return {
        _cid: r.cid, _vid: r.vid,
        party: r.name,
        party_type: r.cid && r.vid ? "Customer & Supplier" : r.cid ? "Customer" : "Supplier",
        phone: r.phone || "",
        invoices: r.invoices,
        sales: r2(r.sales), sales_returns: r2(r.sales_returns), received: r2(r.received),
        bills: r.bills,
        purchases: r2(r.purchases), purchase_returns: r2(r.purchase_returns), paid: r2(r.paid),
        gross_profit: r2(gp),
        margin_pct: r.sales_value ? Math.round((gp * 1000) / r.sales_value) / 10 : 0,
        receivable: r2(r.receivable), payable: r2(r.payable),
        net_balance: r2(net),
        balance_status: Math.abs(net) <= 0.005 ? "Settled" : net > 0 ? "To receive" : "To pay",
        last_activity: r.last || "",
      };
    })
    .sort((a, b) => Math.abs(b.net_balance) - Math.abs(a.net_balance) || (b.sales + b.purchases) - (a.sales + a.purchases));
}

/** RP-12 Party Wise Summary — one row per party: trading, payments, profit, balance. */
router.get("/party-summary", (req, res) => {
  const { from, to } = range(req);
  res.json(partyRows(req.tenant.id, from, to));
});

/**
 * RP-13 Party Statement — running ledger for one party over ?from..?to with
 * opening and closing balances. Pass ?customer_id and/or ?vendor_id (both for a
 * party that is customer and supplier). Positive balance = party owes you.
 */
router.get("/party-statement", (req, res) => {
  const { from, to } = range(req);
  const t = req.tenant.id;
  const cid = Number(req.query.customer_id) || null, vid = Number(req.query.vendor_id) || null;
  const cust = cid && db.prepare("SELECT id, name, phone, email, tax_no, address, city, state FROM customers WHERE id=? AND tenant_id=?").get(cid, t);
  const vend = vid && db.prepare("SELECT id, name, phone, email, tax_no, address, city, state FROM vendors WHERE id=? AND tenant_id=?").get(vid, t);
  if (!cust && !vend) return res.status(404).json({ error: "Party not found" });

  // Every entry as { date, type, ref, debit, credit } — debit raises what the party owes you.
  const entries = [];
  const push = (e) => { if (e.debit > 0.005 || e.credit > 0.005) entries.push(e); };
  if (cust) {
    for (const d of db.prepare("SELECT id, doc_no, doc_type, doc_date, grand_total, received FROM sales WHERE tenant_id=? AND customer_id=? AND status='confirmed' AND doc_date <= ?").all(t, cid, to)) {
      if (d.doc_type === "sale") push({ date: d.doc_date, type: "Sale", ref: d.doc_no, debit: d.grand_total, credit: 0, seq: d.id });
      else {
        push({ date: d.doc_date, type: "Sales Return", ref: d.doc_no, debit: 0, credit: d.grand_total, seq: d.id });
        push({ date: d.doc_date, type: "Refund Paid", ref: d.doc_no, debit: d.received, credit: 0, seq: d.id });
      }
    }
    for (const p of db.prepare("SELECT id, pay_date, amount, account, note FROM payments WHERE tenant_id=? AND kind='receipt' AND party_id=? AND pay_date <= ?").all(t, cid, to))
      push({ date: p.pay_date, type: "Payment In", ref: p.note || p.account, debit: 0, credit: p.amount, seq: 1e9 + p.id });
  }
  if (vend) {
    for (const d of db.prepare("SELECT id, doc_no, doc_type, doc_date, grand_total, paid FROM purchases WHERE tenant_id=? AND vendor_id=? AND status='confirmed' AND doc_date <= ?").all(t, vid, to)) {
      if (d.doc_type === "purchase") push({ date: d.doc_date, type: "Purchase", ref: d.doc_no, debit: 0, credit: d.grand_total, seq: d.id });
      else {
        push({ date: d.doc_date, type: "Purchase Return", ref: d.doc_no, debit: d.grand_total, credit: 0, seq: d.id });
        push({ date: d.doc_date, type: "Refund Received", ref: d.doc_no, debit: 0, credit: d.paid, seq: d.id });
      }
    }
    for (const p of db.prepare("SELECT id, pay_date, amount, account, note FROM payments WHERE tenant_id=? AND kind='payment' AND party_id=? AND pay_date <= ?").all(t, vid, to))
      push({ date: p.pay_date, type: "Payment Out", ref: p.note || p.account, debit: p.amount, credit: 0, seq: 1e9 + p.id });
  }
  // Same day: documents before the payments against them.
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);

  let opening = 0;
  const rows = [];
  let bal = 0;
  for (const e of entries) {
    if (e.date < from) { opening += e.debit - e.credit; continue; }
    if (!rows.length) bal = opening;
    bal += e.debit - e.credit;
    rows.push({ date: e.date, type: e.type, ref: e.ref, debit: r2(e.debit), credit: r2(e.credit), balance: r2(bal) });
  }
  const party = cust || vend;
  res.json({
    party: { ...party, name: party.name, customer_id: cust?.id || null, vendor_id: vend?.id || null },
    from: req.query.from || null, to: req.query.to || null,
    opening: r2(opening),
    rows,
    total_debit: r2(rows.reduce((t2, r) => t2 + r.debit, 0)),
    total_credit: r2(rows.reduce((t2, r) => t2 + r.credit, 0)),
    closing: r2(rows.length ? bal : opening),
  });
});

router.get("/dashboard", (req, res) => {
  const t = req.tenant.id;
  const g = (sql, ...p) => db.prepare(sql).get(t, ...p) || {};
  // Overall (all-time) trading plus the last 30 days, confirmed documents only —
  // the same basis as the register reports the dashboard tiles open, so a tile's
  // figure equals that report's "Total" card.
  const trade = (table, mainType) => g(
    `SELECT COALESCE(SUM(CASE WHEN doc_type='${mainType}' THEN grand_total END),0) total,
            COUNT(CASE WHEN doc_type='${mainType}' THEN 1 END) docs,
            COALESCE(SUM(CASE WHEN doc_type='return' THEN grand_total END),0) returns,
            COALESCE(SUM(CASE WHEN doc_type='${mainType}' AND doc_date >= date('now','-30 day') THEN grand_total END),0) last30
       FROM ${table} WHERE tenant_id=? AND status='confirmed'`
  );
  const st = trade("sales", "sale"), pt = trade("purchases", "purchase");
  const sales30 = r2(st.last30), purch30 = r2(pt.last30);
  const stockValue = g(`SELECT COALESCE(SUM(stock_qty*cost_price),0) v FROM items WHERE tenant_id=?`).v;
  const lowStock = g(`SELECT COUNT(*) c FROM items WHERE tenant_id=? AND stock_qty <= reorder_lvl`).c;
  // Supplier outstanding (payables) — sum each vendor's unpaid balance, counting
  // only those who are net owed (mirrors the /outstanding payables report).
  const payables = g(
    `SELECT COALESCE(SUM(outstanding),0) v FROM (
       SELECT SUM(p.grand_total - p.paid) AS outstanding
       FROM purchases p WHERE p.tenant_id=? AND p.doc_type='purchase' AND p.status='confirmed'
       GROUP BY p.vendor_id HAVING outstanding > 0
     )`
  ).v;
  // Customer outstanding (receivables) — sales-side mirror of the payables
  // query above, counting only customers who are net owed.
  const receivables = g(
    `SELECT COALESCE(SUM(outstanding),0) v FROM (
       SELECT SUM(s.grand_total - s.received) AS outstanding
       FROM sales s WHERE s.tenant_id=? AND s.doc_type='sale' AND s.status='confirmed'
       GROUP BY s.customer_id HAVING outstanding > 0
     )`
  ).v;
  const counts = {
    items: g(`SELECT COUNT(*) c FROM items WHERE tenant_id=?`).c,
    customers: g(`SELECT COUNT(*) c FROM customers WHERE tenant_id=?`).c,
    vendors: g(`SELECT COUNT(*) c FROM vendors WHERE tenant_id=?`).c,
  };
  // last 6 months sales trend
  const trend = db.prepare(
    `SELECT substr(doc_date,1,7) AS month, COALESCE(SUM(grand_total),0) AS sales
     FROM sales WHERE tenant_id=? AND doc_type='sale' AND status='confirmed' AND doc_date >= date('now','-6 month')
     GROUP BY month ORDER BY month`
  ).all(t);
  res.json({
    salesTotal: r2(st.total), salesCount: st.docs, salesReturns: r2(st.returns),
    purchTotal: r2(pt.total), purchCount: pt.docs, purchReturns: r2(pt.returns),
    sales30, purch30, stockValue: Math.round(stockValue * 100) / 100, payables: Math.round(payables * 100) / 100, receivables: Math.round(receivables * 100) / 100, lowStock, counts, trend });
});

/**
 * Business Assistant — plain-language insights for the dashboard card.
 * Each block is null when it has nothing useful to say, so the UI only renders
 * the lines that matter. Money is returned raw; the client formats currency.
 */
router.get("/assistant", (req, res) => {
  const t = req.tenant.id;
  const round = (n) => Math.round((n || 0) * 100) / 100;

  // Receivables — total outstanding & how many customers owe it (mirrors RP-06).
  const recv = db.prepare(
    `SELECT COUNT(*) AS customers, COALESCE(SUM(outstanding),0) AS total FROM (
       SELECT SUM(s.grand_total - s.received) AS outstanding
       FROM sales s WHERE s.tenant_id=? AND s.doc_type='sale' AND s.status='confirmed'
       GROUP BY s.customer_id HAVING outstanding > 0
     )`
  ).get(t);
  const receivables = recv.total > 0 ? { total: round(recv.total), customers: recv.customers } : null;

  // Best-selling product this calendar month, ranked by quantity sold.
  const top = db.prepare(
    `SELECT i.name, COALESCE(SUM(sl.qty),0) AS qty, COALESCE(SUM(sl.line_total),0) AS revenue
     FROM sale_lines sl
     JOIN sales s ON s.id=sl.sale_id
     JOIN items i ON i.id=sl.item_id
     WHERE s.tenant_id=? AND s.doc_type='sale' AND s.status='confirmed'
       AND s.doc_date >= date('now','start of month')
     GROUP BY sl.item_id ORDER BY qty DESC, revenue DESC LIMIT 1`
  ).get(t);
  const topProduct = top && top.qty > 0 ? { name: top.name, qty: round(top.qty), revenue: round(top.revenue) } : null;

  // Gross profit this month (month-to-date) vs all of last month (mirrors RP-05).
  const profitFor = (from, to) => {
    const r = db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN doc_type='sale' THEN subtotal ELSE -subtotal END),0) AS sales_value,
         COALESCE(SUM(cogs),0) AS cost_value
       FROM sales WHERE tenant_id=? AND status='confirmed' AND doc_date BETWEEN ? AND ?`
    ).get(t, from, to);
    return r.sales_value - r.cost_value;
  };
  const dt = (expr) => db.prepare(`SELECT date(${expr}) d`).get().d;
  const thisProfit = profitFor(dt("'now','start of month'"), dt("'now'"));
  const lastProfit = profitFor(dt("'now','start of month','-1 month'"), dt("'now','start of month','-1 day'"));
  let profit = null;
  if (thisProfit !== 0 || lastProfit !== 0) {
    const changePct = lastProfit !== 0 ? Math.round(((thisProfit - lastProfit) / Math.abs(lastProfit)) * 1000) / 10 : null;
    profit = { thisMonth: round(thisProfit), lastMonth: round(lastProfit), changePct, direction: thisProfit >= lastProfit ? "up" : "down" };
  }

  // GST filing countdown — GSTR-3B is due the 20th of the following month. We
  // surface the next upcoming 20th. Only relevant for GST-enabled plans.
  let gst = null;
  if (tierHasFeature(req.tenant.tier, "gst")) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    let due = new Date(today.getFullYear(), today.getMonth(), 20);
    if (today > due) due = new Date(due.getFullYear(), due.getMonth() + 1, 20);
    const daysLeft = Math.round((due - today) / 86400000);
    gst = { ret: "GSTR-3B", dueDate: due.toISOString().slice(0, 10), daysLeft };
  }

  res.json({ receivables, topProduct, profit, gst });
});

module.exports = router;
