import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildPurchaseOrderSelection,
  changedEditableFields,
  createEditDraft,
  deriveOverview,
  filterSortPage,
  guardedActionEligibility,
  purchaseOrderConversionGroups,
  receiptReturnOptions,
  safeApiPath,
  toCsv,
} from "../site/app-helpers.mjs";
import { loadSeed } from "./helpers.mjs";

test("workbench is independently branded, disclosed, and strict-CSP safe", async () => {
  const html = await readFile(new URL("../site/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../site/app.mjs", import.meta.url), "utf8");
  assert.match(html, /Static Procurement Cloud Lab/);
  assert.match(html, /Independent simulator/);
  assert.match(html, /Unaffiliated, synthetic, and static by default/);
  assert.match(html, /Oracle Fusion Cloud Procurement REST APIs/);
  assert.match(html, /default-src 'self'/);
  assert.doesNotMatch(html, /\s(?:style|on[a-z]+)=/i);
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new Function/);
  assert.match(app, /aria-describedby/);
  assert.match(app, /action-explanation/);
  assert.doesNotMatch(`${html}\n${app}`, /serviceWorker|googletag|analytics|telemetry/i);
  for (const view of ["Overview", "Suppliers", "Requisitions", "Purchase Orders", "Receiving", "Invoices", "Approvals", "Simulation / API"]) assert.match(html, new RegExp(view.replace("/", "\\/")));
});

test("every static control ID used by the app exists in HTML", async () => {
  const html = await readFile(new URL("../site/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../site/app.mjs", import.meta.url), "utf8");
  const ids = [...app.matchAll(/DOM\["([^"]+)"\]/g)].map((match) => match[1]);
  assert.ok(ids.length > 50);
  for (const id of new Set(ids)) assert.match(html, new RegExp(`id="${id}"`), id);
});

test("paging, sorting, metrics, path safety, and CSV helpers are deterministic", async () => {
  const seed = await loadSeed();
  const records = Array.from({ length: 125 }, (_, index) => ({ id: String(index).padStart(3, "0"), name: `Row ${index}`, __stableId: String(index) }));
  const page = filterSortPage(records, { search: "Row 1", sortField: "id", direction: "desc", page: 1, pageSize: 10 });
  assert.equal(page.items.length, 10);
  assert.ok(page.items[0].id > page.items.at(-1).id);
  assert.equal(filterSortPage(records, { page: 2 }).items.length, 25);
  const metrics = deriveOverview(seed.resources);
  assert.ok(metrics.requisitionBacklog > 0);
  assert.ok(metrics.pendingApprovals > 0);
  assert.ok(metrics.poCommitmentMinor > 0);
  assert.equal(safeApiPath(`${BASE_FOR_TEST()}/suppliers`), `${BASE_FOR_TEST()}/suppliers`);
  assert.throws(() => safeApiPath("https://outside.example/"), /local procurement REST base/);
  assert.equal(toCsv([{ name: 'A "quoted" value' }], [{ field: "name", label: "Name" }]), '"Name"\r\n"A ""quoted"" value"\r\n');
  const hostile = toCsv([{
    formula: " \t=SUM(A1:A2)",
    command: "@fixture",
    subtraction: "-2+3",
    negativeNumber: -12.5,
    multiline: 'safe,\t"quoted"\nvalue',
  }], [
    { field: "formula", label: "+Formula" },
    { field: "command", label: "Command" },
    { field: "subtraction", label: "Subtraction" },
    { field: "negativeNumber", label: "Negative" },
    { field: "multiline", label: "Multiline" },
  ]);
  assert.equal(
    hostile,
    '"\'+Formula","Command","Subtraction","Negative","Multiline"\r\n'
      + '"\' \t=SUM(A1:A2)","\'@fixture","\'-2+3","-12.5","safe,\t""quoted""\nvalue"\r\n',
  );
});

test("PO conversion helpers group eligible lines and reject mixed or excessive selections", () => {
  const requisition = { BusinessUnitId: "BU-1", CurrencyCode: "USD" };
  const suppliers = [
    { SupplierId: "SUP-1", Supplier: "Alpha", Status: "Active", CurrencyCode: "USD" },
    { SupplierId: "SUP-2", Supplier: "Beta", Status: "Active", CurrencyCode: "USD" },
  ];
  const supplierSites = [
    { SupplierSiteId: "SITE-1", SupplierId: "SUP-1", SiteCode: "A", Status: "Active", PurchasingSiteFlag: true, ProcurementBUId: "BU-1", ProcurementBU: "Main", CurrencyCode: "USD" },
    { SupplierSiteId: "SITE-2", SupplierId: "SUP-2", SiteCode: "B", Status: "Active", PurchasingSiteFlag: true, ProcurementBUId: "BU-1", ProcurementBU: "Main", CurrencyCode: "USD" },
  ];
  const lines = [
    { RequisitionLineId: "LINE-1", LineNumber: 1, ItemNumber: "A", UOMCode: "EA", SupplierId: "SUP-1", SupplierSiteId: "SITE-1", Status: "Approved", OpenQuantity: "5.000" },
    { RequisitionLineId: "LINE-2", LineNumber: 2, ItemNumber: "B", UOMCode: "EA", SupplierId: "SUP-1", SupplierSiteId: "SITE-1", Status: "Partially Ordered", OpenQuantity: "2.000" },
    { RequisitionLineId: "LINE-3", LineNumber: 3, ItemNumber: "C", UOMCode: "EA", SupplierId: "SUP-2", SupplierSiteId: "SITE-2", Status: "Approved", OpenQuantity: "1.000" },
    { RequisitionLineId: "LINE-4", LineNumber: 4, ItemNumber: "D", UOMCode: "EA", SupplierId: "SUP-1", SupplierSiteId: "SITE-1", Status: "Ordered", OpenQuantity: "0.000" },
  ];
  const groups = purchaseOrderConversionGroups(requisition, lines, suppliers, supplierSites);
  assert.deepEqual(groups.map((group) => group.lines.map((line) => line.RequisitionLineId)), [["LINE-1", "LINE-2"], ["LINE-3"]]);
  assert.deepEqual(buildPurchaseOrderSelection(requisition, lines, [
    { RequisitionLineId: "LINE-1", Quantity: "1.500" },
    { RequisitionLineId: "LINE-2", Quantity: "2.000" },
  ], suppliers, supplierSites), {
    lines: [
      { RequisitionLineId: "LINE-1", Quantity: "1.500" },
      { RequisitionLineId: "LINE-2", Quantity: "2.000" },
    ],
  });
  assert.throws(() => buildPurchaseOrderSelection(requisition, lines, [
    { RequisitionLineId: "LINE-1", Quantity: "1.000" },
    { RequisitionLineId: "LINE-3", Quantity: "1.000" },
  ], suppliers, supplierSites), /same supplier and supplier site/);
  assert.throws(() => buildPurchaseOrderSelection(requisition, lines, [
    { RequisitionLineId: "LINE-2", Quantity: "2.001" },
  ], suppliers, supplierSites), /no greater than its open quantity/);
});

test("workbench PO dialog sends an explicit grouped line and quantity selection", async () => {
  const app = await readFile(new URL("../site/app.mjs", import.meta.url), "utf8");
  assert.match(app, /purchaseOrderConversionGroups\(/);
  assert.match(app, /className: "po-conversion-group"/);
  assert.match(app, /name: "RequisitionLineId"/);
  assert.match(app, /name: `Quantity:\$\{line\.RequisitionLineId\}`/);
  assert.match(app, /formData\.getAll\("RequisitionLineId"\)/);
  assert.match(app, /buildPurchaseOrderSelection\(/);
});

test("edit drafts preserve null and PATCH only changed editable fields", () => {
  const record = {
    Description: "Original description",
    Justification: null,
    Status: "Draft",
  };
  const fields = ["Description", "Justification"];
  const draft = createEditDraft(record, fields);
  assert.equal(draft.Justification, null);
  assert.deepEqual(changedEditableFields(record, draft, fields, ["Justification"]), {});
  draft.Description = "Changed description";
  assert.deepEqual(changedEditableFields(record, draft, fields, ["Justification"]), {
    Description: "Changed description",
  });
  draft.Justification = "";
  assert.deepEqual(changedEditableFields(record, draft, fields, ["Justification"]), {
    Description: "Changed description",
  });
});

test("seeded action visibility exposes receipt and invoice guards with explanations", async () => {
  const { resources } = await loadSeed();
  const po = resources.purchaseOrders.find((item) => (
    item.Status === "Open"
    && resources.receipts.some((receipt) => receipt.POHeaderId === item.POHeaderId)
  ));
  const poEligibility = guardedActionEligibility("purchaseOrders", po, {
    receipts: resources.receipts.filter((item) => item.POHeaderId === po.POHeaderId),
    invoices: resources.supplierInvoices.filter((item) => item.POHeaderId === po.POHeaderId),
  });
  assert.equal(poEligibility.cancel.enabled, false);
  assert.match(poEligibility.cancel.reason, /receipt or invoice lineage/);

  const receipt = resources.receipts.find((item) => {
    const lines = resources.receiptLines.filter((line) => line.ReceiptHeaderId === item.ReceiptHeaderId);
    const invoiceLines = resources.supplierInvoiceLines.filter((line) => line.POHeaderId === item.POHeaderId);
    return receiptReturnOptions(lines, invoiceLines).every((line) => line.ReturnableQuantity === 0);
  });
  const lines = resources.receiptLines.filter((line) => line.ReceiptHeaderId === receipt.ReceiptHeaderId);
  const invoiceLines = resources.supplierInvoiceLines.filter((line) => line.POHeaderId === receipt.POHeaderId);
  const receiptEligibility = guardedActionEligibility("receipts", receipt, { lines, invoiceLines });
  assert.equal(receiptEligibility.return.enabled, false);
  assert.match(receiptEligibility.return.reason, /invoiced quantity/);
});

function BASE_FOR_TEST() {
  return "/fscmRestApi/resources/11.13.18.05";
}
