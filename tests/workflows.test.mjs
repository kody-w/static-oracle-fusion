import assert from "node:assert/strict";
import test from "node:test";
import {
  BASE,
  action,
  approveAll,
  createBody,
  createDraft,
  current,
  loadSeed,
  makeOpenPurchaseOrder,
  newTwin,
} from "./helpers.mjs";

test("requisition submit, withdraw, approve, reject, and ordered lineage enforce policy", async (t) => {
  const seed = await loadSeed();
  await t.test("submit and withdraw", async () => {
    const twin = await newTwin();
    const { record } = await createDraft(twin, seed, "withdraw");
    let response = await action(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, "withdraw-submit");
    assert.equal((await response.json()).Status, "Pending Approval");
    response = await action(twin, "requisitions", record.RequisitionHeaderId, "withdraw", { Comment: "Fixture withdrawal." }, "withdraw-action");
    assert.equal((await response.json()).Status, "Withdrawn");
    const invalid = await action(twin, "requisitions", record.RequisitionHeaderId, "withdraw", {}, "withdraw-again");
    assert.equal(invalid.status, 409);
  });

  await t.test("ordered actor approval and rejection", async () => {
    const twin = await newTwin();
    const { record } = await createDraft(twin, seed, "reject");
    await action(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, "reject-submit");
    const pending = await current(twin, "requisitions", record.RequisitionHeaderId);
    const tasks = await (await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${record.RequisitionHeaderId}&limit=20`)).json();
    const assigned = tasks.items.find((item) => item.Status === "Assigned");
    const wrong = seed.resources.procurementAgents.find((item) => item.ProcurementAgentId !== assigned.AssigneeId);
    let response = await twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/action/reject`, {
      method: "POST",
      headers: { "if-match": pending.etag, "x-logical-request-id": "reject-wrong-actor" },
      body: { ActorId: wrong.ProcurementAgentId, Comment: "Wrong actor." },
    });
    assert.equal(response.status, 409);
    response = await twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/action/reject`, {
      method: "POST",
      headers: { "if-match": pending.etag, "x-logical-request-id": "reject-right-actor" },
      body: { ActorId: assigned.AssigneeId, Comment: "Fixture rejection." },
    });
    assert.equal((await response.json()).Status, "Rejected");
  });

  await t.test("high-value two-step policy", async () => {
    const twin = await newTwin();
    const { record } = await createDraft(twin, seed, "high-value", "100.000", "248.00");
    await action(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, "high-submit");
    const first = await approveAll(twin, record.RequisitionHeaderId, "high-approve");
    assert.equal((await first.clone().json()).Status, "Approved");
    const tasks = await (await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${record.RequisitionHeaderId}&limit=20`)).json();
    assert.deepEqual(tasks.items.map((item) => item.Status), ["Approved", "Approved"]);
  });
});

test("create PO, submit, approve, cancel, and close enforce lifecycle and stale ETags", async (t) => {
  const seed = await loadSeed();
  await t.test("create, submit, approve, and manual receiving close", async () => {
    const twin = await newTwin();
    const { po } = await makeOpenPurchaseOrder(twin, seed, "po-flow");
    assert.equal(po.Status, "Open");
    const closed = await action(twin, "purchaseOrders", po.POHeaderId, "close", { Reason: "Fixture manual close.", Mode: "RECEIVING" }, "po-close");
    assert.equal((await closed.json()).Status, "Closed for Receiving");
  });

  await t.test("cancel draft and reject stale action", async () => {
    const twin = await newTwin();
    const { record } = await createDraft(twin, seed, "cancel-po");
    await action(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, "cancel-po-submit-req");
    await approveAll(twin, record.RequisitionHeaderId, "cancel-po-approve-req");
    const created = await action(twin, "requisitions", record.RequisitionHeaderId, "createPurchaseOrder", {}, "cancel-po-create");
    const po = await created.clone().json();
    const staleEtag = created.headers.get("etag");
    const canceled = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/cancel`, {
      method: "POST",
      headers: { "if-match": staleEtag, "x-logical-request-id": "cancel-po-action" },
      body: { Reason: "Fixture cancellation." },
    });
    assert.equal((await canceled.clone().json()).Status, "Canceled");
    const stale = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/close`, {
      method: "POST",
      headers: { "if-match": staleEtag, "x-logical-request-id": "close-stale" },
      body: { Reason: "Stale.", Mode: "RECEIVING" },
    });
    assert.equal(stale.status, 412);
  });
});

test("split PO creation history records Approved then Partially Ordered prior states", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const { record } = await createDraft(twin, seed, "split-history", "5.000");
  await action(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, "split-submit");
  await approveAll(twin, record.RequisitionHeaderId, "split-approve");
  const lines = await (await twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/child/lines?limit=20`)).json();
  let response = await action(twin, "requisitions", record.RequisitionHeaderId, "createPurchaseOrder", {
    lines: [{ RequisitionLineId: lines.items[0].RequisitionLineId, Quantity: "2.000" }],
  }, "split-first-po");
  assert.equal(response.status, 201);
  assert.equal((await current(twin, "requisitions", record.RequisitionHeaderId)).record.Status, "Partially Ordered");
  response = await action(twin, "requisitions", record.RequisitionHeaderId, "createPurchaseOrder", {}, "split-second-po");
  assert.equal(response.status, 201);
  assert.equal((await current(twin, "requisitions", record.RequisitionHeaderId)).record.Status, "Ordered");

  const history = twin.state().resources.documentHistory
    .filter((item) => item.DocumentId === record.RequisitionHeaderId)
    .sort((left, right) => left.Sequence - right.Sequence)
    .filter((item) => item.Action === "Purchase order created");
  assert.deepEqual(history.map((item) => [item.FromStatus, item.ToStatus]), [
    ["Approved", "Partially Ordered"],
    ["Partially Ordered", "Ordered"],
  ]);
});

test("selective single-line, multi-line, and split PO conversion derives untouched balances", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const body = createBody(seed, "5.000");
  body.Description = "Selective multi-line conversion";
  body.lines.push({
    ...body.lines[0],
    ItemNumber: "BRG-6305",
    ItemDescription: "Sealed radial bearing 6305",
    Quantity: "3.000",
  });
  const created = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    headers: { "x-logical-request-id": "selective-create" },
    body,
  });
  const requisition = await created.clone().json();
  await action(twin, "requisitions", requisition.RequisitionHeaderId, "submit", {}, "selective-submit");
  await approveAll(twin, requisition.RequisitionHeaderId, "selective-approve");
  let lines = (await (await twin.fetch(`${BASE}/requisitions/${requisition.RequisitionHeaderId}/child/lines?limit=20&orderBy=LineNumber:asc`)).json()).items;
  const untouchedBefore = await current(twin, "requisitionLines", lines[0].RequisitionLineId);

  const firstPoResponse = await action(twin, "requisitions", requisition.RequisitionHeaderId, "createPurchaseOrder", {
    lines: [{ RequisitionLineId: lines[1].RequisitionLineId, Quantity: "2.000" }],
  }, "selective-first-po");
  assert.equal(firstPoResponse.status, 201);
  const firstPo = await firstPoResponse.clone().json();
  const firstPoLines = await (await twin.fetch(`${BASE}/purchaseOrders/${firstPo.POHeaderId}/child/lines?limit=20`)).json();
  assert.equal(firstPoLines.count, 1);
  assert.equal(firstPoLines.items[0].OrderedQuantity, "2.000");

  const requisitionAfterFirst = await current(twin, "requisitions", requisition.RequisitionHeaderId);
  assert.equal(requisitionAfterFirst.record.Status, "Partially Ordered");
  lines = (await (await twin.fetch(`${BASE}/requisitions/${requisition.RequisitionHeaderId}/child/lines?limit=20&orderBy=LineNumber:asc`)).json()).items;
  assert.deepEqual(lines.map((line) => [line.Status, line.OrderedQuantity, line.OpenQuantity]), [
    ["Approved", "0.000", "5.000"],
    ["Partially Ordered", "2.000", "1.000"],
  ]);
  const untouchedAfter = await current(twin, "requisitionLines", lines[0].RequisitionLineId);
  assert.equal(untouchedAfter.etag, untouchedBefore.etag);

  const secondPoResponse = await action(twin, "requisitions", requisition.RequisitionHeaderId, "createPurchaseOrder", {
    lines: [
      { RequisitionLineId: lines[0].RequisitionLineId, Quantity: "5.000" },
      { RequisitionLineId: lines[1].RequisitionLineId, Quantity: "1.000" },
    ],
  }, "selective-second-po");
  assert.equal(secondPoResponse.status, 201);
  const secondPo = await secondPoResponse.clone().json();
  const secondPoLines = await (await twin.fetch(`${BASE}/purchaseOrders/${secondPo.POHeaderId}/child/lines?limit=20&orderBy=LineNumber:asc`)).json();
  assert.deepEqual(secondPoLines.items.map((line) => line.OrderedQuantity), ["5.000", "1.000"]);
  assert.equal((await current(twin, "requisitions", requisition.RequisitionHeaderId)).record.Status, "Ordered");
  lines = (await (await twin.fetch(`${BASE}/requisitions/${requisition.RequisitionHeaderId}/child/lines?limit=20&orderBy=LineNumber:asc`)).json()).items;
  assert.deepEqual(lines.map((line) => [line.Status, line.OpenQuantity]), [["Ordered", "0.000"], ["Ordered", "0.000"]]);
});

test("mixed supplier/site selections fail atomically without consuming a PO number", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const body = createBody(seed, "2.000");
  const first = body.lines[0];
  const otherSite = seed.resources.supplierSites.find((site) => (
    site.SupplierId !== first.SupplierId
    && site.ProcurementBUId === body.BusinessUnitId
    && site.CurrencyCode === body.CurrencyCode
    && site.Status === "Active"
    && site.PurchasingSiteFlag
    && seed.resources.suppliers.some((supplier) => supplier.SupplierId === site.SupplierId && supplier.Status === "Active")
  ));
  assert.ok(otherSite);
  body.Description = "Mixed supplier selection";
  body.lines.push({
    ...first,
    ItemNumber: "BRG-6405",
    ItemDescription: "Sealed radial bearing 6405",
    SupplierId: otherSite.SupplierId,
    SupplierSiteId: otherSite.SupplierSiteId,
  });
  const created = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body });
  const requisition = await created.clone().json();
  await action(twin, "requisitions", requisition.RequisitionHeaderId, "submit", {}, "mixed-submit");
  await approveAll(twin, requisition.RequisitionHeaderId, "mixed-approve");
  const lines = (await (await twin.fetch(`${BASE}/requisitions/${requisition.RequisitionHeaderId}/child/lines?limit=20&orderBy=LineNumber:asc`)).json()).items;
  const before = twin.stateDigest();
  const rejected = await action(twin, "requisitions", requisition.RequisitionHeaderId, "createPurchaseOrder", {
    lines: lines.map((line) => ({ RequisitionLineId: line.RequisitionLineId, Quantity: line.OpenQuantity })),
  }, "mixed-rejected");
  assert.equal(rejected.status, 409);
  assert.equal(twin.stateDigest(), before);
  const accepted = await action(twin, "requisitions", requisition.RequisitionHeaderId, "createPurchaseOrder", {
    lines: [{ RequisitionLineId: lines[0].RequisitionLineId, Quantity: lines[0].OpenQuantity }],
  }, "mixed-subset");
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).OrderNumber, "PO-MG-2026-0013");
});

test("partial receipt, full receipt, return, overreceipt, and overreturn stay atomic", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const { po, response: approved } = await makeOpenPurchaseOrder(twin, seed, "receiving");
  let lines = await (await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/child/lines?limit=20&expand=schedules`)).json();
  const line = lines.items[0];
  const schedule = line.schedules.items[0];
  let response = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/receive`, {
    method: "POST",
    headers: { "if-match": approved.headers.get("etag"), "x-logical-request-id": "partial-receive" },
    body: {
      InventoryOrganizationId: schedule.InventoryOrganizationId,
      lines: [{ POLineId: line.POLineId, Quantity: "2.000", UOMCode: line.UOMCode }],
    },
  });
  assert.equal(response.status, 201);
  const receipt = await response.clone().json();
  let poNow = await current(twin, "purchaseOrders", po.POHeaderId);
  assert.equal(poNow.record.ReceivedQuantity, "2.000");
  assert.equal(poNow.record.OpenQuantity, "3.000");

  const beforeOver = twin.stateDigest();
  response = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/receive`, {
    method: "POST",
    headers: { "if-match": poNow.etag, "x-logical-request-id": "over-receive" },
    body: {
      InventoryOrganizationId: schedule.InventoryOrganizationId,
      lines: [{ POLineId: line.POLineId, Quantity: "4.000", UOMCode: line.UOMCode }],
    },
  });
  assert.equal(response.status, 409);
  assert.equal(twin.stateDigest(), beforeOver);

  const receiptCurrent = await current(twin, "receipts", receipt.ReceiptHeaderId);
  const receiptLines = await (await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/child/lines?limit=20`)).json();
  response = await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/action/return`, {
    method: "POST",
    headers: { "if-match": receiptCurrent.etag, "x-logical-request-id": "partial-return" },
    body: {
      Reason: "Fixture quality return.",
      lines: [{ ReceiptLineId: receiptLines.items[0].ReceiptLineId, Quantity: "1.000", UOMCode: line.UOMCode }],
    },
  });
  assert.equal((await response.clone().json()).Status, "Partially Returned");
  poNow = await current(twin, "purchaseOrders", po.POHeaderId);
  assert.equal(poNow.record.ReturnedQuantity, "1.000");
  assert.equal(poNow.record.OpenQuantity, "4.000");

  const beforeReturn = twin.stateDigest();
  const overReturn = await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/action/return`, {
    method: "POST",
    headers: { "if-match": response.headers.get("etag"), "x-logical-request-id": "over-return" },
    body: {
      Reason: "Too much.",
      lines: [{ ReceiptLineId: receiptLines.items[0].ReceiptLineId, Quantity: "2.000", UOMCode: line.UOMCode }],
    },
  });
  assert.equal(overReturn.status, 409);
  assert.equal(twin.stateDigest(), beforeReturn);
});

test("received purchase orders cannot be canceled and invoices remain read-only", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const { po, response: approved } = await makeOpenPurchaseOrder(twin, seed, "guard");
  const lines = await (await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/child/lines?limit=20&expand=schedules`)).json();
  const line = lines.items[0];
  const schedule = line.schedules.items[0];
  await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/receive`, {
    method: "POST",
    headers: { "if-match": approved.headers.get("etag"), "x-logical-request-id": "guard-receive" },
    body: { InventoryOrganizationId: schedule.InventoryOrganizationId, lines: [{ POLineId: line.POLineId, Quantity: "1.000" }] },
  });
  const currentPo = await current(twin, "purchaseOrders", po.POHeaderId);
  const canceled = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/cancel`, {
    method: "POST",
    headers: { "if-match": currentPo.etag, "x-logical-request-id": "guard-cancel" },
    body: { Reason: "Not allowed." },
  });
  assert.equal(canceled.status, 409);
  const invoice = seed.resources.supplierInvoices[0];
  const invoiceCurrent = await current(twin, "supplierInvoices", invoice.InvoiceId);
  const patch = await twin.fetch(`${BASE}/supplierInvoices/${invoice.InvoiceId}`, {
    method: "PATCH",
    headers: { "if-match": invoiceCurrent.etag, "x-logical-request-id": "invoice-patch" },
    body: { Status: "Paid" },
  });
  assert.equal(patch.status, 405);
});

test("returns preserve actual prior states and do not reopen a manual receiving close", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const { po, response: approved } = await makeOpenPurchaseOrder(twin, seed, "closed-return");
  const lines = await (await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/child/lines?limit=20&expand=schedules`)).json();
  const line = lines.items[0];
  const schedule = line.schedules.items[0];
  const received = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/receive`, {
    method: "POST",
    headers: { "if-match": approved.headers.get("etag") },
    body: {
      InventoryOrganizationId: schedule.InventoryOrganizationId,
      lines: [{ POLineId: line.POLineId, Quantity: "2.000" }],
    },
  });
  const receipt = await received.clone().json();
  let poNow = await current(twin, "purchaseOrders", po.POHeaderId);
  const closed = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/close`, {
    method: "POST",
    headers: { "if-match": poNow.etag },
    body: { Reason: "Manual receiving close remains authoritative.", Mode: "RECEIVING" },
  });
  assert.equal((await closed.json()).Status, "Closed for Receiving");
  const receiptLine = (await (await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/child/lines?limit=20`)).json()).items[0];

  for (const [index, quantity] of ["0.500", "0.500"].entries()) {
    const receiptNow = await current(twin, "receipts", receipt.ReceiptHeaderId);
    const returned = await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/action/return`, {
      method: "POST",
      headers: { "if-match": receiptNow.etag },
      body: {
        Reason: `Repeated return ${index + 1}.`,
        lines: [{ ReceiptLineId: receiptLine.ReceiptLineId, Quantity: quantity }],
      },
    });
    assert.equal((await returned.json()).Status, "Partially Returned");
  }

  poNow = await current(twin, "purchaseOrders", po.POHeaderId);
  assert.equal(poNow.record.Status, "Closed for Receiving");
  const poLine = twin.state().resources.purchaseOrderLines.find((item) => item.POLineId === line.POLineId);
  const updatedSchedule = twin.state().resources.purchaseOrderSchedules.find((item) => item.ScheduleId === schedule.ScheduleId);
  const request = twin.state().resources.receivingReceiptRequests.find((item) => item.ScheduleId === schedule.ScheduleId);
  assert.equal(poLine.Status, "Closed for Receiving");
  assert.equal(updatedSchedule.Status, "Closed for Receiving");
  assert.equal(request.Status, "Closed");

  const receiptHistory = twin.state().resources.documentHistory
    .filter((item) => item.DocumentId === receipt.ReceiptHeaderId)
    .sort((left, right) => left.Sequence - right.Sequence);
  assert.deepEqual(receiptHistory.slice(-2).map((item) => item.FromStatus), ["Received", "Partially Returned"]);
  assert.ok(receiptHistory.at(-1).ActionDate > receipt.CreationDate);
  const poHistory = twin.state().resources.documentHistory
    .filter((item) => item.DocumentId === po.POHeaderId)
    .sort((left, right) => left.Sequence - right.Sequence);
  assert.deepEqual(poHistory.slice(-2).map((item) => [item.FromStatus, item.ToStatus]), [
    ["Closed for Receiving", "Closed for Receiving"],
    ["Closed for Receiving", "Closed for Receiving"],
  ]);
});

test("invoice allocation blocks returns below the referenced receipt-line quantity", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const allocation = seed.resources.supplierInvoiceLines.find((invoiceLine) => {
    const receiptLine = seed.resources.receiptLines.find((line) => line.ReceiptLineId === invoiceLine.ReceiptLineId);
    return invoiceLine.Quantity === receiptLine.NetQuantity;
  });
  const receiptLine = seed.resources.receiptLines.find((line) => line.ReceiptLineId === allocation.ReceiptLineId);
  const receipt = seed.resources.receipts.find((item) => item.ReceiptHeaderId === receiptLine.ReceiptHeaderId);
  const selected = await current(twin, "receipts", receipt.ReceiptHeaderId);
  const response = await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/action/return`, {
    method: "POST",
    headers: { "if-match": selected.etag },
    body: {
      Reason: "Invoiced quantity cannot be returned.",
      lines: [{ ReceiptLineId: receiptLine.ReceiptLineId, Quantity: "0.001" }],
    },
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).detail, /invoiced quantity/);
});

test("every documented action rejects missing and stale ETags before transaction work", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const requisition = seed.resources.requisitions[0];
  const purchaseOrder = seed.resources.purchaseOrders[0];
  const receipt = seed.resources.receipts[0];
  const bindings = [
    ...["submit", "withdraw", "approve", "reject", "createPurchaseOrder"].map((name) => ["requisitions", requisition.RequisitionHeaderId, name]),
    ...["submit", "approve", "cancel", "close", "receive"].map((name) => ["purchaseOrders", purchaseOrder.POHeaderId, name]),
    ["receipts", receipt.ReceiptHeaderId, "return"],
  ];
  for (const [resource, identifier, name] of bindings) {
    let response = await twin.fetch(`${BASE}/${resource}/${identifier}/action/${name}`, {
      method: "POST",
      headers: { "x-logical-request-id": `missing-${resource}-${name}` },
      body: {},
    });
    assert.equal(response.status, 428, `${resource}.${name} missing`);
    response = await twin.fetch(`${BASE}/${resource}/${identifier}/action/${name}`, {
      method: "POST",
      headers: {
        "if-match": 'W/"g0-r0-stale0000000000"',
        "x-logical-request-id": `stale-${resource}-${name}`,
      },
      body: {},
    });
    assert.equal(response.status, 412, `${resource}.${name} stale`);
  }
});

test("every documented action recovers deterministically from post-commit response loss", async (t) => {
  const seed = await loadSeed();
  const retry = { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 };

  async function postCommit(twin, resource, identifier, name, body, logicalId) {
    twin.setFaultPlan([{
      type: "post-commit-loss",
      match: { method: "POST", logicalRequestId: logicalId },
    }]);
    const response = await action(twin, resource, identifier, name, body, logicalId);
    assert.ok(response.ok, `${resource}.${name}`);
    return response;
  }

  async function approvedRequisition(twin, prefix) {
    const { record } = await createDraft(twin, seed, `${prefix}-draft`);
    await action(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, `${prefix}-submit`);
    await approveAll(twin, record.RequisitionHeaderId, `${prefix}-approve`);
    return record.RequisitionHeaderId;
  }

  async function draftPurchaseOrder(twin, prefix) {
    const requisitionId = await approvedRequisition(twin, `${prefix}-req`);
    const response = await action(twin, "requisitions", requisitionId, "createPurchaseOrder", {}, `${prefix}-create`);
    return response.clone().json();
  }

  await t.test("requisition submit and withdraw", async () => {
    const twin = await newTwin({ retry });
    const { record } = await createDraft(twin, seed, "post-submit-withdraw");
    await postCommit(twin, "requisitions", record.RequisitionHeaderId, "submit", {}, "post-submit-action");
    const withdrawn = await postCommit(twin, "requisitions", record.RequisitionHeaderId, "withdraw", { Comment: "Post-commit test." }, "post-withdraw-action");
    assert.equal((await withdrawn.json()).Status, "Withdrawn");
  });

  await t.test("requisition approve and reject", async () => {
    let twin = await newTwin({ retry });
    let created = await createDraft(twin, seed, "post-approve");
    await action(twin, "requisitions", created.record.RequisitionHeaderId, "submit", {}, "post-approve-submit");
    let tasks = await (await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${created.record.RequisitionHeaderId}&limit=20`)).json();
    let assigned = tasks.items.find((item) => item.Status === "Assigned");
    let response = await postCommit(twin, "requisitions", created.record.RequisitionHeaderId, "approve", { ActorId: assigned.AssigneeId }, "post-approve-action");
    assert.equal((await response.json()).Status, "Approved");

    twin = await newTwin({ retry });
    created = await createDraft(twin, seed, "post-reject");
    await action(twin, "requisitions", created.record.RequisitionHeaderId, "submit", {}, "post-reject-submit");
    tasks = await (await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${created.record.RequisitionHeaderId}&limit=20`)).json();
    assigned = tasks.items.find((item) => item.Status === "Assigned");
    response = await postCommit(twin, "requisitions", created.record.RequisitionHeaderId, "reject", { ActorId: assigned.AssigneeId, Comment: "Post-commit rejection." }, "post-reject-action");
    assert.equal((await response.json()).Status, "Rejected");
  });

  await t.test("PO creation, submit, and approve", async () => {
    const twin = await newTwin({ retry });
    const requisitionId = await approvedRequisition(twin, "post-po");
    const created = await postCommit(twin, "requisitions", requisitionId, "createPurchaseOrder", {}, "post-create-po-action");
    const po = await created.clone().json();
    const submitted = await postCommit(twin, "purchaseOrders", po.POHeaderId, "submit", {}, "post-submit-po-action");
    assert.equal((await submitted.clone().json()).Status, "Pending Approval");
    const tasks = await (await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${po.POHeaderId}&limit=20`)).json();
    const assigned = tasks.items.find((item) => item.Status === "Assigned");
    const approved = await postCommit(twin, "purchaseOrders", po.POHeaderId, "approve", { ActorId: assigned.AssigneeId }, "post-approve-po-action");
    assert.equal((await approved.json()).Status, "Open");
  });

  await t.test("PO cancel and close", async () => {
    let twin = await newTwin({ retry });
    let po = await draftPurchaseOrder(twin, "post-cancel");
    let response = await postCommit(twin, "purchaseOrders", po.POHeaderId, "cancel", { Reason: "Post-commit cancellation." }, "post-cancel-po-action");
    assert.equal((await response.json()).Status, "Canceled");

    twin = await newTwin({ retry });
    ({ po } = await makeOpenPurchaseOrder(twin, seed, "post-close"));
    response = await postCommit(twin, "purchaseOrders", po.POHeaderId, "close", { Reason: "Post-commit close.", Mode: "RECEIVING" }, "post-close-po-action");
    assert.equal((await response.json()).Status, "Closed for Receiving");
  });

  await t.test("PO receive and receipt return", async () => {
    const twin = await newTwin({ retry });
    const { po } = await makeOpenPurchaseOrder(twin, seed, "post-receive");
    const lines = await (await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/child/lines?limit=20&expand=schedules`)).json();
    const line = lines.items[0];
    const schedule = line.schedules.items[0];
    const received = await postCommit(twin, "purchaseOrders", po.POHeaderId, "receive", {
      InventoryOrganizationId: schedule.InventoryOrganizationId,
      lines: [{ POLineId: line.POLineId, Quantity: "2.000", UOMCode: line.UOMCode }],
    }, "post-receive-po-action");
    const receipt = await received.clone().json();
    const receiptLines = await (await twin.fetch(`${BASE}/receipts/${receipt.ReceiptHeaderId}/child/lines?limit=20`)).json();
    const returned = await postCommit(twin, "receipts", receipt.ReceiptHeaderId, "return", {
      Reason: "Post-commit return.",
      lines: [{ ReceiptLineId: receiptLines.items[0].ReceiptLineId, Quantity: "1.000", UOMCode: line.UOMCode }],
    }, "post-return-receipt-action");
    assert.equal((await returned.json()).Status, "Partially Returned");
  });
});
