/**
 * Payment In / Payment Out service — AC-06, shared by /api/payments (all tiers)
 * and /api/accounting/payments (kept for back-compat). Single source of truth so
 * the two entry points can never drift.
 *
 *  Payment In  (kind 'receipt') — money received from a customer; settles oldest
 *               open SALES first, surplus stays as an advance.
 *  Payment Out (kind 'payment') — money paid to a vendor; settles oldest open
 *               confirmed PURCHASES first, surplus stays as an advance.
 *
 * Receivable/payable tracking (the received/paid columns) works at every tier.
 * The double-entry ledger posting only happens when the tenant's plan includes
 * accounting (Standard+); Basic tenants still get accurate party balances.
 *
 * Two kinds of payment row live in the `payments` table:
 *  - STANDALONE: recorded here. Its settlements are kept in payment_allocations
 *    and its ledger entry carries ref_type 'payment' / ref_id = payment id, so an
 *    edit or delete reverses exactly what it did, then (for edit) re-applies.
 *  - BILL-LINKED: logged by the sales/purchases routes when money is taken at
 *    bill time ("Received against INV-…" / "Paid against PO-…"). Its money is
 *    part of that document's received/paid column and of the document's own
 *    ledger entry, so editing it adjusts the document and posts a correcting
 *    entry tagged with the document's ref (a later edit of the bill wipes and
 *    re-posts all of it consistently).
 */
const db = require("./db");
const { ensureChart, postEntry } = require("./accounting");
const { tierHasFeature } = require("./entitlements");

const round = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
const httpErr = (s, m) => { const e = new Error(m); e.httpStatus = s; return e; };
const cashCodeOf = (account) => (account === "bank" ? "1010" : "1000");
const flip = (lines) => lines.map((l) => ({ code: l.code, debit: l.credit, credit: l.debit }));
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Per-kind wiring so receipts (settle sales) and payments (settle purchases)
// share one allocation/ledger code path and can never drift.
const CFG = {
  receipt: {
    partyTable: "customers", partyName: "customer",
    docTable: "sales", docRef: "sale", partyCol: "customer_id", paidCol: "received",
    docFilter: "doc_type='sale' AND status!='cancelled'",
    billNote: "Received against ",
    memo: (account) => `Payment In (${account})`,
    oldMemo: (account) => `Receipt (${account})`, // label used by early versions
    entry: (cashCode, amt) => [{ code: cashCode, debit: amt }, { code: "1100", credit: amt }],
  },
  payment: {
    partyTable: "vendors", partyName: "vendor",
    docTable: "purchases", docRef: "purchase", partyCol: "vendor_id", paidCol: "paid",
    docFilter: "doc_type='purchase' AND status='confirmed'",
    billNote: "Paid against ",
    memo: (account) => `Payment Out (${account})`,
    oldMemo: (account) => `Payment (${account})`, // label used by early versions
    entry: (cashCode, amt) => [{ code: "2000", debit: amt }, { code: cashCode, credit: amt }],
  },
};

/**
 * Open bills (unsettled docs) for a party — powers bill-wise allocation in the UI.
 * With `excludePaymentId` (editing a payment), that payment's own allocations are
 * added back, so its bills show as open again and `allocated` pre-fills the form.
 */
function openBills(tenantId, kind, partyId, excludePaymentId = 0) {
  const c = CFG[kind];
  if (!c || !partyId) return [];
  return db.prepare(
    `SELECT d.id, d.doc_no, d.doc_date, d.grand_total,
            ROUND(d.${c.paidCol} - COALESCE(a.amount,0), 2) AS paid,
            ROUND(d.grand_total - d.${c.paidCol} + COALESCE(a.amount,0), 2) AS outstanding,
            ROUND(COALESCE(a.amount,0), 2) AS allocated
       FROM ${c.docTable} d
       LEFT JOIN (SELECT doc_id, SUM(amount) amount FROM payment_allocations WHERE payment_id=? GROUP BY doc_id) a
              ON a.doc_id = d.id
      WHERE d.tenant_id=? AND d.${c.partyCol}=? AND ${c.docFilter.replace(/\b(doc_type|status)\b/g, "d.$1")}
        AND (d.grand_total > d.${c.paidCol} OR a.amount > 0)
      ORDER BY d.doc_date, d.id`
  ).all(Number(excludePaymentId) || 0, tenantId, partyId);
}

/**
 * List payments with the party name resolved. Optional filters:
 * kind, from/to (YYYY-MM-DD, inclusive), party_id, account (cash|bank).
 * Each row also carries:
 *   linked_doc_id/linked_doc_no — set for bill-linked rows (logged on an invoice/bill)
 *   settled_docs / settled_total — what a standalone payment settled
 */
function listPayments(tenantId, kind, filters = {}) {
  const where = ["p.tenant_id = ?"];
  const args = [tenantId];
  if (kind === "receipt" || kind === "payment") { where.push("p.kind = ?"); args.push(kind); }
  if (ISO_DATE.test(filters.from || "")) { where.push("p.pay_date >= ?"); args.push(filters.from); }
  if (ISO_DATE.test(filters.to || "")) { where.push("p.pay_date <= ?"); args.push(filters.to); }
  if (Number(filters.party_id) > 0) { where.push("p.party_id = ?"); args.push(Number(filters.party_id)); }
  if (filters.account === "cash" || filters.account === "bank") { where.push("p.account = ?"); args.push(filters.account); }
  return db.prepare(
    `SELECT p.*,
            CASE WHEN p.kind='receipt' THEN c.name ELSE v.name END AS party_name,
            COALESCE(sd.id, pd.id) AS linked_doc_id,
            COALESCE(sd.doc_no, pd.doc_no) AS linked_doc_no,
            CASE WHEN p.kind='receipt'
              THEN (SELECT GROUP_CONCAT(d.doc_no, ', ') FROM payment_allocations a JOIN sales d ON d.id=a.doc_id WHERE a.payment_id=p.id)
              ELSE (SELECT GROUP_CONCAT(d.doc_no, ', ') FROM payment_allocations a JOIN purchases d ON d.id=a.doc_id WHERE a.payment_id=p.id)
            END AS settled_docs,
            ROUND(COALESCE((SELECT SUM(amount) FROM payment_allocations a WHERE a.payment_id=p.id),0),2) AS settled_total
     FROM payments p
     LEFT JOIN customers c ON p.kind='receipt' AND c.id=p.party_id
     LEFT JOIN vendors   v ON p.kind='payment' AND v.id=p.party_id
     LEFT JOIN sales     sd ON p.kind='receipt' AND p.alloc_tracked=0 AND sd.tenant_id=p.tenant_id
                           AND sd.customer_id=p.party_id AND p.note = '${CFG.receipt.billNote}' || sd.doc_no
     LEFT JOIN purchases pd ON p.kind='payment' AND p.alloc_tracked=0 AND pd.tenant_id=p.tenant_id
                           AND pd.vendor_id=p.party_id AND p.note = '${CFG.payment.billNote}' || pd.doc_no
     WHERE ${where.join(" AND ")}
     ORDER BY p.pay_date DESC, p.id DESC`
  ).all(...args);
}

/** Parties (customers for receipts, vendors for payments) with open balance. */
function partiesWithBalance(tenantId, kind) {
  if (kind === "receipt") {
    return db.prepare(
      `SELECT c.id, c.name,
              ROUND(COALESCE((SELECT SUM(s.grand_total - s.received) FROM sales s
                WHERE s.tenant_id=c.tenant_id AND s.customer_id=c.id
                  AND s.doc_type='sale' AND s.status!='cancelled' AND s.grand_total > s.received),0),2) AS outstanding
       FROM customers c WHERE c.tenant_id=? ORDER BY c.name`
    ).all(tenantId);
  }
  return db.prepare(
    `SELECT v.id, v.name,
            ROUND(COALESCE((SELECT SUM(p.grand_total - p.paid) FROM purchases p
              WHERE p.tenant_id=v.tenant_id AND p.vendor_id=v.id
                AND p.doc_type='purchase' AND p.status='confirmed' AND p.grand_total > p.paid),0),2) AS outstanding
     FROM vendors v WHERE v.tenant_id=? ORDER BY v.name`
  ).all(tenantId);
}

/** Shared field validation for create and edit. */
function validate(body, c) {
  const { account, amount, pay_date, note } = body || {};
  if (!["cash", "bank"].includes(account)) throw httpErr(400, "account must be cash or bank");
  const amt = round(Number(amount));
  if (!(amt > 0)) throw httpErr(400, "amount must be positive");
  if (pay_date && !ISO_DATE.test(pay_date)) throw httpErr(400, "pay_date must be YYYY-MM-DD");
  // The bill-time note format is how bill-linked rows are recognised — a typed
  // note must not impersonate one (an invoice edit deletes rows by that note).
  if (note && String(note).startsWith(c.billNote))
    throw httpErr(400, `A note can't start with "${c.billNote.trim()}" — that wording is reserved for payments taken on an invoice/bill`);
  return { amt, date: pay_date || new Date().toISOString().slice(0, 10) };
}

/**
 * Settle docs, post the ledger and write the payment row + its allocations.
 * Must run inside a transaction. `existingId` re-uses that row (edit) instead of
 * inserting a new one.
 */
function applyPayment(tenant, body, existingId) {
  const tenantId = tenant.id;
  const { kind, party_id, account, note } = body || {};
  if (!["receipt", "payment"].includes(kind)) throw httpErr(400, "kind must be receipt or payment");
  const c = CFG[kind];
  const { amt, date } = validate(body, c);
  const postsLedger = tierHasFeature(tenant.tier, "accounting");
  if (postsLedger) ensureChart(tenantId);

  const explicit = Array.isArray(body?.allocations)
    ? body.allocations.filter((a) => round(a?.amount) > 0)
    : null;

  if (!db.prepare(`SELECT id FROM ${c.partyTable} WHERE id=? AND tenant_id=?`).get(party_id, tenantId))
    throw httpErr(400, `Unknown ${c.partyName}`);

  let left = amt;
  const allocations = [];
  const settle = (d, alloc) => {
    db.prepare(`UPDATE ${c.docTable} SET ${c.paidCol} = ${c.paidCol} + ? WHERE id=?`).run(alloc, d.id);
    allocations.push({ doc_id: d.id, doc_no: d.doc_no, amount: alloc });
    left = round(left - alloc);
  };

  if (explicit && explicit.length) {
    // Bill-wise: settle exactly the bills the user picked, in the order given.
    for (const a of explicit) {
      const d = db.prepare(
        `SELECT id, doc_no, grand_total, ${c.paidCol} AS paid FROM ${c.docTable}
          WHERE id=? AND tenant_id=? AND ${c.partyCol}=? AND ${c.docFilter}`
      ).get(a.doc_id, tenantId, party_id);
      if (!d) throw httpErr(400, "A selected bill is not open for this party");
      const openBal = round(d.grand_total - d.paid);
      const alloc = round(a.amount);
      if (alloc > openBal) throw httpErr(400, `Allocation for ${d.doc_no} exceeds its open balance`);
      if (alloc > left) throw httpErr(400, "Allocations exceed the payment amount");
      settle(d, alloc);
    }
  } else {
    // Default: auto-settle oldest open docs first.
    const docs = db.prepare(
      `SELECT id, doc_no, grand_total, ${c.paidCol} AS paid FROM ${c.docTable}
        WHERE tenant_id=? AND ${c.partyCol}=? AND ${c.docFilter} AND grand_total > ${c.paidCol}
        ORDER BY doc_date, id`
    ).all(tenantId, party_id);
    for (const d of docs) {
      if (left <= 0) break;
      settle(d, round(Math.min(left, d.grand_total - d.paid)));
    }
  }

  let id = existingId;
  if (id) {
    db.prepare("UPDATE payments SET party_id=?, account=?, amount=?, pay_date=?, note=?, alloc_tracked=1 WHERE id=? AND tenant_id=?")
      .run(party_id, account, amt, date, note || null, id, tenantId);
  } else {
    id = db.prepare(
      "INSERT INTO payments (tenant_id, kind, party_id, account, amount, pay_date, note, alloc_tracked) VALUES (?,?,?,?,?,?,?,1)"
    ).run(tenantId, kind, party_id, account, amt, date, note || null).lastInsertRowid;
  }
  const insAlloc = db.prepare("INSERT INTO payment_allocations (payment_id, doc_id, amount) VALUES (?,?,?)");
  for (const a of allocations) insAlloc.run(id, a.doc_id, a.amount);

  if (postsLedger)
    postEntry(tenantId, { date, memo: c.memo(account), ref_type: "payment", ref_id: id }, c.entry(cashCodeOf(account), amt));

  return { id, allocations, unallocated: round(left), posted: postsLedger };
}

/**
 * Record a payment. `tenant` must carry { id, tier }. Returns
 * { id, allocations, unallocated, posted }.
 *
 * Allocation is bill-wise: pass `body.allocations` = [{ doc_id, amount }, …] to
 * settle specific invoices/bills by the amounts given. Omit it to fall back to
 * the default oldest-first (FIFO) auto-settlement. Either way any amount left
 * over after settling stays on the party as an advance.
 */
function recordPayment(tenant, body) {
  return db.transaction(() => applyPayment(tenant, body, null))();
}

/* ───────────────────────── edit / delete ───────────────────────── */

function getPayment(tenantId, id) {
  const p = db.prepare("SELECT * FROM payments WHERE id=? AND tenant_id=?").get(id, tenantId);
  if (!p) throw httpErr(404, "Payment not found");
  return p;
}

/**
 * For a bill-linked row: { linked: true, doc } (doc may be null if the bill is
 * gone). Standalone rows: { linked: false }.
 */
function billLink(tenantId, p) {
  const c = CFG[p.kind];
  if (p.alloc_tracked || !p.note || !p.note.startsWith(c.billNote)) return { linked: false };
  const doc = db.prepare(`SELECT * FROM ${c.docTable} WHERE tenant_id=? AND ${c.partyCol}=? AND doc_no=?`)
    .get(tenantId, p.party_id, p.note.slice(c.billNote.length));
  return { linked: true, doc: doc || null };
}

/** Undo a standalone payment's settlements against invoices/bills. */
function unsettle(tenantId, p) {
  const c = CFG[p.kind];
  const dec = db.prepare(`UPDATE ${c.docTable} SET ${c.paidCol} = MAX(0, ROUND(${c.paidCol} - ?, 2)) WHERE id=? AND tenant_id=?`);
  if (p.alloc_tracked) {
    for (const a of db.prepare("SELECT doc_id, amount FROM payment_allocations WHERE payment_id=?").all(p.id))
      dec.run(a.amount, a.doc_id, tenantId);
    db.prepare("DELETE FROM payment_allocations WHERE payment_id=?").run(p.id);
    return;
  }
  // Legacy payment (recorded before allocations were kept): it settled oldest-first,
  // so unwind newest-first — never below what was paid on the bill itself.
  let left = round(p.amount);
  const docs = db.prepare(
    `SELECT id, doc_no, ${c.paidCol} AS paid FROM ${c.docTable}
      WHERE tenant_id=? AND ${c.partyCol}=? AND ${c.docFilter} AND ${c.paidCol} > 0
      ORDER BY doc_date DESC, id DESC`
  ).all(tenantId, p.party_id);
  const billTime = db.prepare("SELECT COALESCE(SUM(amount),0) v FROM payments WHERE tenant_id=? AND kind=? AND note=?");
  for (const d of docs) {
    if (left <= 0) break;
    const floor = billTime.get(tenantId, p.kind, c.billNote + d.doc_no).v;
    const take = round(Math.min(left, d.paid - floor));
    if (take > 0) { dec.run(take, d.id, tenantId); left = round(left - take); }
  }
}

/** Remove a standalone payment's ledger entry. */
function removeLedger(tenantId, p) {
  let entries = db.prepare("SELECT id FROM journal_entries WHERE tenant_id=? AND ref_type='payment' AND ref_id=?").all(tenantId, p.id);
  if (!entries.length) {
    // Legacy entries were posted without a ref id — match on date, memo (current
    // or early-version label) and amount.
    const c = CFG[p.kind];
    const e = db.prepare(
      `SELECT je.id FROM journal_entries je
        WHERE je.tenant_id=? AND je.ref_type='payment' AND je.ref_id IS NULL AND je.entry_date=? AND je.memo IN (?, ?)
          AND (SELECT ROUND(SUM(debit),2) FROM journal_lines WHERE entry_id=je.id)=?
        ORDER BY je.id LIMIT 1`
    ).get(tenantId, p.pay_date, c.memo(p.account), c.oldMemo(p.account), round(p.amount));
    if (e) entries = [e];
  }
  for (const e of entries) {
    db.prepare("DELETE FROM journal_lines WHERE entry_id=?").run(e.id);
    db.prepare("DELETE FROM journal_entries WHERE id=?").run(e.id);
  }
}

/**
 * Change (or with newAmt 0, remove) the money taken on a bill. Adjusts the
 * document's received/paid and, when the document was posted to the ledger,
 * posts a correcting entry under the document's own ref.
 */
function adjustBillPayment(tenantId, p, doc, { amt, account, date }) {
  const c = CFG[p.kind];
  const newPaid = round(doc[c.paidCol] - p.amount + amt);
  if (newPaid > round(doc.grand_total) + 0.005) {
    const room = round(doc.grand_total - doc[c.paidCol] + p.amount);
    throw httpErr(400, `That's more than ${doc.doc_no} allows — at most ${room} can be recorded against it`);
  }
  db.prepare(`UPDATE ${c.docTable} SET ${c.paidCol}=?, payment_account=? WHERE id=?`)
    .run(Math.max(0, newPaid), account || doc.payment_account, doc.id);

  const posted = db.prepare("SELECT 1 FROM journal_entries WHERE tenant_id=? AND ref_type=? AND ref_id=? LIMIT 1")
    .get(tenantId, c.docRef, doc.id);
  if (posted) {
    const ref = { ref_type: c.docRef, ref_id: doc.id };
    postEntry(tenantId, { ...ref, date: doc.doc_date, memo: `Reversed ${c.billNote.trim().toLowerCase()} ${doc.doc_no}` },
      flip(c.entry(cashCodeOf(p.account), round(p.amount))));
    if (amt > 0)
      postEntry(tenantId, { ...ref, date, memo: `${c.billNote.trim()} ${doc.doc_no} (${account})` },
        c.entry(cashCodeOf(account), amt));
  }
}

/**
 * Edit a payment. Standalone: reverse its settlements + ledger, then re-apply
 * with the new details (party, amount, account, date, note, allocations).
 * Bill-linked: amount/account/date only — party and note stay tied to the bill.
 */
function updatePayment(tenant, id, body) {
  return db.transaction(() => {
    const p = getPayment(tenant.id, id);
    const c = CFG[p.kind];
    const link = billLink(tenant.id, p);
    if (link.linked) {
      if (body?.party_id != null && Number(body.party_id) !== Number(p.party_id))
        throw httpErr(400, `This payment was taken on ${link.doc?.doc_no || "a bill"} — its ${c.partyName} can't be changed here`);
      const { amt, date } = validate({ ...body, note: null }, c);
      if (link.doc) adjustBillPayment(tenant.id, p, link.doc, { amt, account: body.account, date });
      db.prepare("UPDATE payments SET account=?, amount=?, pay_date=? WHERE id=?").run(body.account, amt, date, p.id);
      return { id: p.id, linked_doc_no: link.doc?.doc_no || null, allocations: [], unallocated: 0 };
    }
    unsettle(tenant.id, p);
    removeLedger(tenant.id, p);
    return applyPayment(tenant, { ...body, kind: p.kind }, p.id);
  })();
}

/** Delete a payment, reversing its settlements and ledger effect. */
function deletePayment(tenant, id) {
  return db.transaction(() => {
    const p = getPayment(tenant.id, id);
    const link = billLink(tenant.id, p);
    if (link.linked) {
      if (link.doc) adjustBillPayment(tenant.id, p, link.doc, { amt: 0, account: null, date: p.pay_date });
    } else {
      unsettle(tenant.id, p);
      removeLedger(tenant.id, p);
    }
    db.prepare("DELETE FROM payment_allocations WHERE payment_id=?").run(p.id);
    db.prepare("DELETE FROM payments WHERE id=?").run(p.id);
    return { id: p.id, kind: p.kind, linked_doc_no: link.doc?.doc_no || null };
  })();
}

module.exports = {
  listPayments, partiesWithBalance, openBills, recordPayment, updatePayment, deletePayment, getPayment, round,
};
