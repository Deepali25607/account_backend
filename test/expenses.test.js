/**
 * Expense CRUD + filters — edit must reverse and re-post the ledger entry,
 * delete must remove it, filters must narrow the list.
 *
 * Run:  node --test test/expenses.test.js
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PORT = 5097;
const BASE = `http://localhost:${PORT}`;
const DB = path.join(__dirname, "exp-test.sqlite");
let server, T;

const api = async (method, pathname, body) => {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...(T ? { Authorization: `Bearer ${T}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  return { status: res.status, data };
};

before(async () => {
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);
  server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: DB, JWT_SECRET: "test-secret" },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + "/health"); if (r.ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  T = (await api("POST", "/api/auth/register", { company: "Exp Co", name: "Owner", email: "exp@test.com", password: "pass1234", tier: "premium" })).data.token;
  assert.ok(T, "registered");
});

after(() => {
  if (server) server.kill();
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch { /* locked */ }
});

const tb = async () => {
  const { data } = await api("GET", "/api/accounting/trial-balance");
  const net = (code) => { const r = data.rows.find((x) => x.code === code); return r ? Math.round((r.debit - r.credit) * 100) / 100 : 0; };
  return { balanced: data.balanced, cash: net("1000"), bank: net("1010"), opex: net("5300") };
};

test("expense edit re-posts the ledger, delete removes it, filters narrow the list", async () => {
  const base = await tb();
  const a = (await api("POST", "/api/expenses", { category: "Rent", amount: 1000, account: "cash", expense_date: "2026-03-01" })).data;
  await api("POST", "/api/expenses", { category: "Salaries", amount: 500, account: "bank", expense_date: "2026-04-01" });

  // filters
  assert.strictEqual((await api("GET", "/api/expenses?category=Rent")).data.length, 1);
  assert.strictEqual((await api("GET", "/api/expenses?account=bank")).data.length, 1);
  assert.strictEqual((await api("GET", "/api/expenses?from=2026-03-15&to=2026-04-30")).data.length, 1);

  // edit: Rent 1000 cash → Electricity 1200 bank
  const ed = await api("PUT", `/api/expenses/${a.id}`, { category: "Electricity", amount: 1200, account: "bank", expense_date: "2026-03-02", note: "fixed" });
  assert.strictEqual(ed.status, 200, JSON.stringify(ed.data));
  assert.strictEqual(ed.data.category, "Electricity");
  let now = await tb();
  assert.ok(now.balanced);
  assert.strictEqual(now.cash, base.cash);
  assert.strictEqual(now.bank, base.bank - 1700);
  assert.strictEqual(now.opex, base.opex + 1700);

  // validation + 404
  assert.strictEqual((await api("PUT", `/api/expenses/${a.id}`, { category: "", amount: 1, account: "cash" })).status, 400);
  assert.strictEqual((await api("PUT", "/api/expenses/999999", { category: "X", amount: 1, account: "cash" })).status, 404);

  // delete removes its ledger entry
  assert.strictEqual((await api("DELETE", `/api/expenses/${a.id}`)).status, 200);
  now = await tb();
  assert.strictEqual(now.bank, base.bank - 500);
  assert.strictEqual(now.opex, base.opex + 500);
});

const expenses = async () => (await api("GET", "/api/expenses")).data;

test("backup includes expenses + categories; after restore, editing still re-posts the ledger", async () => {
  await api("POST", "/api/expenses/categories", { name: "Courier" });
  await api("POST", "/api/expenses", { category: "Courier", amount: 250, account: "cash", expense_date: "2026-05-01" });
  const before = await expenses();
  const tbBefore = await tb();

  const backup = (await api("GET", "/api/backup/export")).data;
  assert.ok(Array.isArray(backup.data.expenses) && backup.data.expenses.length === before.length);
  assert.ok(backup.data.expense_categories.some((c) => c.name === "Courier"));

  // change things after the backup, then restore: the backup's state wins
  await api("POST", "/api/expenses", { category: "Rent", amount: 9999, account: "cash" });
  const imp = await api("POST", "/api/backup/import", backup);
  assert.strictEqual(imp.status, 200, JSON.stringify(imp.data));
  const after = await expenses();
  assert.deepStrictEqual(after.map((x) => [x.category, x.amount, x.expense_date]), before.map((x) => [x.category, x.amount, x.expense_date]));
  assert.deepStrictEqual(await tb(), tbBefore);
  assert.ok((await api("GET", "/api/expenses/categories")).data.includes("Courier"));

  // ledger entries point at the restored expense ids, so an edit moves the money cleanly
  const courier = after.find((x) => x.category === "Courier");
  await api("PUT", `/api/expenses/${courier.id}`, { category: "Courier", amount: 300, account: "bank", expense_date: courier.expense_date });
  const now = await tb();
  assert.ok(now.balanced);
  assert.strictEqual(now.cash, tbBefore.cash + 250);
  assert.strictEqual(now.bank, tbBefore.bank - 300);
  assert.strictEqual(now.opex, tbBefore.opex + 50);
});

test("restoring an older backup without expense data keeps current expenses", async () => {
  const backup = (await api("GET", "/api/backup/export")).data;
  delete backup.data.expenses;
  delete backup.data.expense_categories;
  const current = await expenses();
  assert.ok(current.length > 0);
  const imp = await api("POST", "/api/backup/import", backup);
  assert.strictEqual(imp.status, 200, JSON.stringify(imp.data));
  assert.deepStrictEqual((await expenses()).map((x) => x.id), current.map((x) => x.id));
});
