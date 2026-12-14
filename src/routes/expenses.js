/**
 * Business expenses (rent, salaries, utilities, …). Available to every tier —
 * like payments, expense tracking is core. On accounting tiers each expense
 * also posts a balanced ledger entry (Dr 5300 Operating Expenses / Cr Cash or
 * Bank); editing reverses and re-posts it, deleting removes it.
 */
const express = require("express");
const db = require("../db");
const { auth, logAction } = require("../middleware");
const { ensureChart, postEntry } = require("../accounting");
const { tierHasFeature } = require("../entitlements");

const router = express.Router();
router.use(auth);

const round = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const httpErr = (s, m) => { const e = new Error(m); e.httpStatus = s; return e; };
const fail = (res, e) => res.status(e.httpStatus || 500).json({ error: e.message });

// Starter suggestions; merged with whatever categories the tenant already used.
const DEFAULT_CATEGORIES = [
  "Rent", "Salaries", "Electricity", "Internet & Phone", "Transport",
  "Repairs & Maintenance", "Office Supplies", "Marketing", "Bank Charges", "Miscellaneous",
];

/** GET /expenses?from=&to=&category=&account= — history, newest first. */
router.get("/", (req, res) => {
  const { from, to, category, account } = req.query;
  const where = ["tenant_id = ?"];
  const args = [req.tenant.id];
  if (ISO_DATE.test(from || "")) { where.push("expense_date >= ?"); args.push(from); }
  if (ISO_DATE.test(to || "")) { where.push("expense_date <= ?"); args.push(to); }
  if (category) { where.push("category = ?"); args.push(String(category)); }
  if (account === "cash" || account === "bank") { where.push("account = ?"); args.push(account); }
  res.json(
    db.prepare(
      `SELECT * FROM expenses WHERE ${where.join(" AND ")} ORDER BY expense_date DESC, id DESC`
    ).all(...args)
  );
});

/** The tenant's categories: created ones + ones used on expenses + starters. */
function categoryList(tenantId) {
  const created = db.prepare(
    `SELECT name FROM expense_categories WHERE tenant_id=? ORDER BY name`
  ).all(tenantId).map((r) => r.name);
  const used = db.prepare(
    `SELECT DISTINCT category FROM expenses WHERE tenant_id=? ORDER BY category`
  ).all(tenantId).map((r) => r.category);
  return [...new Set([...created, ...used, ...DEFAULT_CATEGORIES])];
}

/** GET /expenses/categories — options for the category picker. */
router.get("/categories", (req, res) => {
  res.json(categoryList(req.tenant.id));
});

/** POST /expenses/categories — create a category. Returns the updated list. */
router.post("/categories", (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  const r = db.prepare(
    "INSERT OR IGNORE INTO expense_categories (tenant_id, name) VALUES (?,?)"
  ).run(req.tenant.id, name);
  if (r.changes) logAction(req, "create", "expense_category", r.lastInsertRowid);
  res.status(r.changes ? 201 : 200).json({ name, categories: categoryList(req.tenant.id) });
});

/** Validate the editable fields shared by create and edit. */
function readBody(body) {
  const { category, amount, expense_date, account, paid_to, note } = body || {};
  const cat = String(category || "").trim();
  const amt = round(amount);
  if (!cat) throw httpErr(400, "category is required");
  if (!(amt > 0)) throw httpErr(400, "amount must be positive");
  if (!["cash", "bank"].includes(account)) throw httpErr(400, "account must be cash or bank");
  if (expense_date && !ISO_DATE.test(expense_date)) throw httpErr(400, "expense_date must be YYYY-MM-DD");
  const date = expense_date || new Date().toISOString().slice(0, 10);
  return { cat, amt, date, account, paid_to: paid_to || null, note: note || null };
}

const memoOf = (cat, account) => `Expense: ${cat} (${account})`;

/** Post an expense's ledger entry (accounting tiers only). */
function postExpense(tenant, id, { cat, amt, date, account }) {
  if (!tierHasFeature(tenant.tier, "accounting")) return;
  ensureChart(tenant.id);
  postEntry(tenant.id,
    { date, memo: memoOf(cat, account), ref_type: "expense", ref_id: id },
    [
      { code: "5300", debit: amt },
      { code: account === "bank" ? "1010" : "1000", credit: amt },
    ]
  );
}

/**
 * Remove an expense's ledger entry. Entries normally carry ref_id = expense id;
 * a backup restore drops that ref (ref_id becomes NULL), so fall back to the
 * matching memo/date/amount. journal_lines cascade off journal_entries.
 */
function removeExpenseLedger(tenantId, row) {
  const r = db.prepare("DELETE FROM journal_entries WHERE tenant_id=? AND ref_type='expense' AND ref_id=?").run(tenantId, row.id);
  if (r.changes) return;
  const e = db.prepare(
    `SELECT je.id FROM journal_entries je
      WHERE je.tenant_id=? AND je.ref_type='expense' AND je.ref_id IS NULL AND je.entry_date=? AND je.memo=?
        AND (SELECT ROUND(SUM(debit),2) FROM journal_lines WHERE entry_id=je.id)=?
      ORDER BY je.id LIMIT 1`
  ).get(tenantId, row.expense_date, memoOf(row.category, row.account), round(row.amount));
  if (e) db.prepare("DELETE FROM journal_entries WHERE id=?").run(e.id);
}

// Auto-register a typed category so it shows up in the picker next time.
const registerCategory = (tenantId, cat) =>
  db.prepare("INSERT OR IGNORE INTO expense_categories (tenant_id, name) VALUES (?,?)").run(tenantId, cat);

/** POST /expenses — record an expense. */
router.post("/", (req, res) => {
  try {
    const v = readBody(req.body);
    const row = db.transaction(() => {
      registerCategory(req.tenant.id, v.cat);
      const r = db.prepare(
        `INSERT INTO expenses (tenant_id, category, amount, expense_date, account, paid_to, note, created_by)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(req.tenant.id, v.cat, v.amt, v.date, v.account, v.paid_to, v.note, req.user.id);
      postExpense(req.tenant, r.lastInsertRowid, v);
      return db.prepare("SELECT * FROM expenses WHERE id=?").get(r.lastInsertRowid);
    })();
    logAction(req, "create", "expense", row.id);
    res.status(201).json(row);
  } catch (e) { fail(res, e); }
});

/** PUT /expenses/:id — edit an expense: reverse its ledger entry, update, re-post. */
router.put("/:id", (req, res) => {
  try {
    const old = db.prepare("SELECT * FROM expenses WHERE id=? AND tenant_id=?").get(req.params.id, req.tenant.id);
    if (!old) throw httpErr(404, "Expense not found");
    const v = readBody(req.body);
    const row = db.transaction(() => {
      registerCategory(req.tenant.id, v.cat);
      removeExpenseLedger(req.tenant.id, old);
      db.prepare(
        "UPDATE expenses SET category=?, amount=?, expense_date=?, account=?, paid_to=?, note=? WHERE id=?"
      ).run(v.cat, v.amt, v.date, v.account, v.paid_to, v.note, old.id);
      postExpense(req.tenant, old.id, v);
      return db.prepare("SELECT * FROM expenses WHERE id=?").get(old.id);
    })();
    logAction(req, "edit", "expense", row.id);
    res.json(row);
  } catch (e) { fail(res, e); }
});

/** DELETE /expenses/:id — remove an expense and its ledger entry (if any). */
router.delete("/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM expenses WHERE id=? AND tenant_id=?").get(req.params.id, req.tenant.id);
  if (!row) return res.status(404).json({ error: "Expense not found" });
  db.transaction(() => {
    removeExpenseLedger(req.tenant.id, row);
    db.prepare("DELETE FROM expenses WHERE id=?").run(row.id);
  })();
  logAction(req, "delete", "expense", row.id);
  res.json({ ok: true });
});

module.exports = router;
