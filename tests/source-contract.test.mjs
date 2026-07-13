import assert from "node:assert/strict";
import test from "node:test";
import { loadSeed } from "./helpers.mjs";
import { TENANT_CONFIG, TENANT_SCHEMA } from "../site/tenant-schema.mjs";

test("generated schema and tenant configuration are deeply immutable", () => {
  assert.equal(Object.isFrozen(TENANT_SCHEMA), true);
  assert.equal(Object.isFrozen(TENANT_SCHEMA.resources.requisitions.fields), true);
  assert.equal(Object.isFrozen(TENANT_CONFIG), true);
  assert.equal(Object.isFrozen(TENANT_CONFIG.tenant), true);
});

test("fixture has the documented deterministic procurement profile", async () => {
  const seed = await loadSeed();
  assert.equal(seed.profile, "oracle-fusion-procurement-public-docs-subset");
  assert.equal(seed.epoch, "2026-04-06T09:00:00.000Z");
  assert.equal(seed.tenant.name, "Meridian Grove Manufacturing");
  assert.equal(seed.tenant.url, "https://erp.meridiangrove.example");
  assert.deepEqual(
    Object.fromEntries(Object.entries(seed.resources).map(([name, records]) => [name, records.length])),
    {
      approvalTasks: 27,
      businessUnits: 3,
      deliverToLocations: 10,
      documentHistory: 113,
      inventoryOrganizations: 4,
      procurementAgents: 5,
      purchaseOrderDistributions: 32,
      purchaseOrderLines: 32,
      purchaseOrderSchedules: 32,
      purchaseOrders: 12,
      receiptLines: 25,
      receipts: 10,
      receivingReceiptRequests: 32,
      requisitionLines: 45,
      requisitions: 18,
      supplierInvoiceLines: 23,
      supplierInvoices: 8,
      supplierSites: 20,
      suppliers: 12,
    },
  );
});

test("fixture identifiers, contacts, dates, and decimals use deterministic reserved forms", async () => {
  const seed = await loadSeed();
  const identifiers = [];
  const emailValues = [];
  for (const records of Object.values(seed.resources)) {
    for (const record of records) {
      for (const [field, value] of Object.entries(record)) {
        if (/Id$/.test(field) && typeof value === "string") identifiers.push(value);
        if (/Email$/.test(field)) emailValues.push(value);
        if (/Date$/.test(field) && value !== null) assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        if (/(Amount|Quantity|Price)$/.test(field) && typeof value === "string") assert.match(value, /^(?:0|[1-9]\d*)\.\d{2,3}$/);
      }
    }
  }
  assert.ok(identifiers.length > 500);
  for (const identifier of identifiers) assert.match(identifier, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for (const email of emailValues) assert.ok(email.endsWith(".example"));
  assert.equal(new Set(seed.resources.suppliers.map((item) => item.SupplierId)).size, 12);
});

test("requisition, PO, receipt, and invoice lineages reconcile quantities and totals", async () => {
  const { resources } = await loadSeed();
  const reqLines = new Map(resources.requisitionLines.map((line) => [line.RequisitionLineId, line]));
  const poLines = new Map(resources.purchaseOrderLines.map((line) => [line.POLineId, line]));
  for (const requisition of resources.requisitions) {
    const lines = resources.requisitionLines.filter((line) => line.RequisitionHeaderId === requisition.RequisitionHeaderId);
    assert.equal(lines.reduce((sum, line) => sum + line.LineAmountMinor, 0), requisition.TotalAmountMinor);
  }
  for (const po of resources.purchaseOrders) {
    const lines = resources.purchaseOrderLines.filter((line) => line.POHeaderId === po.POHeaderId);
    assert.equal(lines.reduce((sum, line) => sum + line.LineAmountMinor, 0), po.TotalAmountMinor);
    assert.equal(lines.reduce((sum, line) => sum + Number(line.OpenQuantity), 0).toFixed(3), po.OpenQuantity);
    for (const line of lines) {
      assert.ok(reqLines.has(line.RequisitionLineId));
      assert.ok(Number(line.ReceivedQuantity) - Number(line.ReturnedQuantity) <= Number(line.OrderedQuantity));
      assert.equal((Number(line.OrderedQuantity) - Number(line.NetReceivedQuantity)).toFixed(3), line.OpenQuantity);
    }
  }
  for (const receiptLine of resources.receiptLines) {
    assert.ok(poLines.has(receiptLine.POLineId));
    assert.ok(Number(receiptLine.ReturnedQuantity) <= Number(receiptLine.ReceivedQuantity));
  }
  for (const invoice of resources.supplierInvoices) {
    const lines = resources.supplierInvoiceLines.filter((line) => line.InvoiceId === invoice.InvoiceId);
    assert.equal(lines.reduce((sum, line) => sum + line.LineAmountMinor, 0), invoice.InvoiceAmountMinor);
    for (const line of lines) {
      const receiptLine = resources.receiptLines.find((item) => item.ReceiptLineId === line.ReceiptLineId);
      assert.equal(receiptLine.POLineId, line.POLineId);
      assert.ok(Number(line.Quantity) <= Number(receiptLine.NetQuantity));
    }
  }
  for (const receiptLine of resources.receiptLines) {
    const allocated = resources.supplierInvoiceLines
      .filter((line) => line.ReceiptLineId === receiptLine.ReceiptLineId)
      .reduce((sum, line) => sum + Number(line.Quantity), 0);
    assert.ok(allocated <= Number(receiptLine.NetQuantity));
  }
});
