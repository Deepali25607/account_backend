/**
 * Payment In / Payment Out — AC-06. Available to every tier (receivable/payable
 * tracking is core); ledger posting is added automatically for accounting tiers.
 * Edit/delete reverse the payment's settlements and ledger effect, then (edit)
 * re-apply — gated by the sales (receipts) / purchases (payments) permissions.
 */
const express = require("express");
const db = require("../db");
const { auth, logAction } = require("../middleware");
const { hasPermission } = require("../permissions");
const { listPayments, partiesWithBalance, openBills, recordPayment, updatePayment, deletePayment, getPayment } = require("../payment-service");

const router = express.Router();
router.use(auth);

const fail = (res, e) => res.status(e.httpStatus || 500).json({ error: e.message });

const rowById = (id) => db.prepare(
  `SELECT p.*, CASE WHEN p.kind='receipt'
            THEN (SELECT name FROM customers WHERE id=p.party_id)
            ELSE (SELECT name FROM vendors   WHERE id=p.party_id) END AS party_name
   FROM payments p WHERE p.id=?`
).get(id);

/** Receipts are governed by the sales module's permissions, payments by purchases'. */
function allowedOn(req, id, action) {
  const p = getPayment(req.tenant.id, id); // 404s for another tenant's id
  const module = p.kind === "receipt" ? "sales" : "purchases";
  if (!hasPermission(req.tenant.id, req.user.role, module, `can_${action}`)) {
    const e = new Error(`You don't have permission to ${action} payments`); e.httpStatus = 403; throw e;
  }
}

/** GET /payments?kind=&from=&to=&party_id=&account= — payment history. */
router.get("/", (req, res) => {
  const { kind, from, to, party_id, account } = req.query;
  res.json(listPayments(req.tenant.id, kind, { from, to, party_id, account }));
});

/** GET /payments/parties?kind=receipt|payment — parties + their open balance. */
router.get("/parties", (req, res) => {
  const kind = req.query.kind === "payment" ? "payment" : "receipt";
  res.json(partiesWithBalance(req.tenant.id, kind));
});

/** GET /payments/bills?kind=&party_id=&exclude_payment=… — a party's open bills. */
router.get("/bills", (req, res) => {
  const kind = req.query.kind === "payment" ? "payment" : "receipt";
  res.json(openBills(req.tenant.id, kind, Number(req.query.party_id), Number(req.query.exclude_payment) || 0));
});

/** POST /payments — record a Payment In (receipt) or Payment Out (payment). */
router.post("/", (req, res) => {
  try {
    const result = recordPayment(req.tenant, req.body);
    logAction(req, "create", "payment", result.id);
    res.status(201).json({ ...rowById(result.id), allocations: result.allocations, unallocated: result.unallocated, posted: result.posted });
  } catch (e) { fail(res, e); }
});

/** PUT /payments/:id — edit a payment (reverse + re-apply). */
router.put("/:id", (req, res) => {
  try {
    allowedOn(req, req.params.id, "edit");
    const result = updatePayment(req.tenant, req.params.id, req.body);
    logAction(req, "edit", "payment", result.id);
    res.json({ ...rowById(result.id), allocations: result.allocations, unallocated: result.unallocated, linked_doc_no: result.linked_doc_no || null });
  } catch (e) { fail(res, e); }
});

/** DELETE /payments/:id — delete a payment and undo its effects. */
router.delete("/:id", (req, res) => {
  try {
    allowedOn(req, req.params.id, "delete");
    const result = deletePayment(req.tenant, req.params.id);
    logAction(req, "delete", "payment", result.id);
    res.json(result);
  } catch (e) { fail(res, e); }
});

module.exports = router;
