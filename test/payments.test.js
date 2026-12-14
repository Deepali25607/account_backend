/**
 * Payment In / Out edit & delete — checks that editing or deleting a payment
 * puts invoice balances and the ledger (cash/bank, receivable) back exactly.
 *
 * Run:  node --test test/payments.test.js
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PORT = 5098;
const BASE = `http://localhost:${PORT}`;
const DB = path.join(__dirname, "pay-test.sqlite");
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
  T = (await api("POST", "/api/auth/register", { company: "Pay Co", name: "Owner", email: "pay@test.com", password: "pass1234", tier: "premium" })).data.token;
  assert.ok(T, "registered");
});

after(() => {
  if (server) server.kill();
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch { /* locked */ }
});

const tb = async () => {
  const { data } = await api("GET", "/api/accounting/trial-balance");
  const net = (code) => { const r = data.rows.find((x) => x.code === code); return Math.round((r.debit - r.credit) * 100) / 100; };
  return { balanced: data.balanced, cash: net("1000"), bank: net("1010"), ar: net("1100") };
};
const sale = async (id) => (await api("GET", `/api/sales/${id}`)).data;

test("standalone Payment In: edit and delete reverse settlements and ledger", async () => {
  const item = (await api("POST", "/api/items", { sku: "P-1", name: "Widget", material_type: "trading", stock_qty: 100 })).data;
  const cust = (await api("POST", "/api/customers", { name: "Acme" })).data;
  const s1 = (await api("POST", "/api/sales", { customer_id: cust.id, doc_date: "2026-01-01", lines: [{ item_id: item.id, qty: 1, unit_price: 100, tax_rate: 0 }] })).data;
  const s2 = (await api("POST", "/api/sales", { customer_id: cust.id, doc_date: "2026-01-02", lines: [{ item_id: item.id, qty: 1, unit_price: 100, tax_rate: 0 }] })).data;
  const base = await tb();

  // 150 auto-settles s1 fully and 50 of s2
  const pay = (await api("POST", "/api/payments", { kind: "receipt", party_id: cust.id, account: "cash", amount: 150, pay_date: "2026-01-05" })).data;
  assert.strictEqual((await sale(s1.id)).received, 100);
  assert.strictEqual((await sale(s2.id)).received, 50);

  // list shows what it settled + date filter works
  let list = (await api("GET", "/api/payments?kind=receipt&from=2026-01-05&to=2026-01-05")).data;
  assert.strictEqual(list.length, 1);
  assert.match(list[0].settled_docs, /INV/);
  assert.strictEqual((await api("GET", "/api/payments?kind=receipt&from=2026-02-01")).data.length, 0);

  // edit: 80 to bank, settled against s2 only
  const ed = await api("PUT", `/api/payments/${pay.id}`, { party_id: cust.id, account: "bank", amount: 80, pay_date: "2026-01-06", allocations: [{ doc_id: s2.id, amount: 80 }] });
  assert.strictEqual(ed.status, 200, JSON.stringify(ed.data));
  assert.strictEqual((await sale(s1.id)).received, 0);
  assert.strictEqual((await sale(s2.id)).received, 80);
  let now = await tb();
  assert.ok(now.balanced);
  assert.strictEqual(now.cash, base.cash);
  assert.strictEqual(now.bank, base.bank + 80);
  assert.strictEqual(now.ar, base.ar - 80);

  // the edit form sees its own allocation added back
  const bills = (await api("GET", `/api/payments/bills?kind=receipt&party_id=${cust.id}&exclude_payment=${pay.id}`)).data;
  assert.strictEqual(bills.find((b) => b.id === s2.id).allocated, 80);
  assert.strictEqual(bills.find((b) => b.id === s2.id).outstanding, 100);

  // delete: everything back to where it started
  assert.strictEqual((await api("DELETE", `/api/payments/${pay.id}`)).status, 200);
  assert.strictEqual((await sale(s2.id)).received, 0);
  now = await tb();
  assert.deepStrictEqual(now, base);
  assert.strictEqual((await api("DELETE", `/api/payments/${pay.id}`)).status, 404);
});

test("bill-linked Payment In: edit adjusts the invoice, delete removes it", async () => {
  const item = (await api("POST", "/api/items", { sku: "P-2", name: "Gadget", material_type: "trading", stock_qty: 100 })).data;
  const cust = (await api("POST", "/api/customers", { name: "Beta" })).data;
  const base = await tb();
  const s = (await api("POST", "/api/sales", { customer_id: cust.id, received: 60, payment_account: "cash", lines: [{ item_id: item.id, qty: 1, unit_price: 100, tax_rate: 0 }] })).data;
  const row = (await api("GET", `/api/payments?kind=receipt&party_id=${cust.id}`)).data[0];
  assert.strictEqual(row.linked_doc_no, s.doc_no);

  // party and note are tied to the invoice
  const other = (await api("POST", "/api/customers", { name: "Gamma" })).data;
  assert.strictEqual((await api("PUT", `/api/payments/${row.id}`, { party_id: other.id, account: "cash", amount: 60 })).status, 400);
  // can't exceed the invoice total
  assert.strictEqual((await api("PUT", `/api/payments/${row.id}`, { party_id: cust.id, account: "cash", amount: 101 })).status, 400);

  const ed = await api("PUT", `/api/payments/${row.id}`, { party_id: cust.id, account: "bank", amount: 100, pay_date: row.pay_date });
  assert.strictEqual(ed.status, 200, JSON.stringify(ed.data));
  assert.strictEqual(ed.data.note, `Received against ${s.doc_no}`);
  assert.strictEqual((await sale(s.id)).received, 100);
  let now = await tb();
  assert.ok(now.balanced);
  assert.strictEqual(now.cash, base.cash);
  assert.strictEqual(now.bank, base.bank + 100);
  assert.strictEqual(now.ar, base.ar);

  assert.strictEqual((await api("DELETE", `/api/payments/${row.id}`)).status, 200);
  assert.strictEqual((await sale(s.id)).received, 0);
  now = await tb();
  assert.strictEqual(now.bank, base.bank);
  assert.strictEqual(now.ar, base.ar + 100);
});

test("backup round-trip keeps payment allocations and ledger refs, so delete still reverses", async () => {
  const item = (await api("POST", "/api/items", { sku: "P-3", name: "Thing", material_type: "trading", stock_qty: 100 })).data;
  const cust = (await api("POST", "/api/customers", { name: "Epsilon" })).data;
  await api("POST", "/api/sales", { customer_id: cust.id, lines: [{ item_id: item.id, qty: 1, unit_price: 100, tax_rate: 0 }] });
  await api("POST", "/api/payments", { kind: "receipt", party_id: cust.id, account: "cash", amount: 40 });
  const base = await tb();

  const backup = (await api("GET", "/api/backup/export")).data;
  const imp = await api("POST", "/api/backup/import", backup);
  assert.strictEqual(imp.status, 200, JSON.stringify(imp.data));
  assert.deepStrictEqual(await tb(), base);

  const custs = (await api("GET", "/api/customers")).data;
  const newCust = (Array.isArray(custs) ? custs : custs.rows).find((c) => c.name === "Epsilon");
  const pay = (await api("GET", `/api/payments?kind=receipt&party_id=${newCust.id}`)).data.find((p) => !p.linked_doc_no);
  assert.match(pay.settled_docs, /INV/);
  assert.strictEqual((await api("DELETE", `/api/payments/${pay.id}`)).status, 200);
  const after = await tb();
  assert.ok(after.balanced);
  assert.strictEqual(after.cash, base.cash - 40);
  assert.strictEqual(after.ar, base.ar + 40);
});

test("typed notes can't impersonate a bill-linked payment", async () => {
  const cust = (await api("POST", "/api/customers", { name: "Delta" })).data;
  const r = await api("POST", "/api/payments", { kind: "receipt", party_id: cust.id, account: "cash", amount: 10, note: "Received against INV-00001" });
  assert.strictEqual(r.status, 400);
});
