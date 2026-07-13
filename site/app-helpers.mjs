export const PAGE_SIZE = 50;

export function formatMoney(value, currency = "USD") {
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function formatQuantity(value) {
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) return "—";
  return amount.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

export function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function statusTone(status) {
  const normalized = String(status || "").toLowerCase();
  if (/(approved|open|active|received|validated|paid|matched)/.test(normalized)) return "positive";
  if (/(pending|draft|hold|partial|assigned|due)/.test(normalized)) return "warning";
  if (/(rejected|canceled|inactive|returned)/.test(normalized)) return "negative";
  return "neutral";
}

export function filterSortPage(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  const search = String(options.search || "").trim().toLocaleLowerCase("en-US");
  const sortField = options.sortField || null;
  const direction = options.direction === "desc" ? -1 : 1;
  const page = Number.isSafeInteger(options.page) && options.page >= 0 ? options.page : 0;
  const pageSize = Number.isSafeInteger(options.pageSize) && options.pageSize > 0 ? options.pageSize : PAGE_SIZE;
  const filtered = search
    ? records.filter((record) => Object.values(record).some((value) => {
      if (value === null || typeof value === "object") return false;
      return String(value).toLocaleLowerCase("en-US").includes(search);
    }))
    : [...records];
  if (sortField) {
    filtered.sort((left, right) => {
      const a = left[sortField];
      const b = right[sortField];
      if (a === b) return String(left.__stableId || "").localeCompare(String(right.__stableId || ""));
      if (a === null || a === undefined) return -direction;
      if (b === null || b === undefined) return direction;
      return (typeof a === "number" && typeof b === "number"
        ? a - b
        : String(a).localeCompare(String(b), "en-US", { numeric: true })) * direction;
    });
  }
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  return {
    items: filtered.slice(safePage * pageSize, (safePage + 1) * pageSize),
    total: filtered.length,
    page: safePage,
    pageCount,
    pageSize,
  };
}

export function deriveOverview(resources) {
  const requisitions = resources.requisitions || [];
  const purchaseOrders = resources.purchaseOrders || [];
  const receiptRequests = resources.receivingReceiptRequests || [];
  const invoices = resources.supplierInvoices || [];
  const approvals = resources.approvalTasks || [];
  const poCommitmentMinor = purchaseOrders
    .filter((record) => !["Canceled", "Closed"].includes(record.Status))
    .reduce((sum, record) => sum + record.TotalAmountMinor, 0);
  const openQuantity = purchaseOrders.reduce((sum, record) => sum + Number(record.OpenQuantity || 0), 0);
  return {
    requisitionBacklog: requisitions.filter((record) => ["Draft", "Pending Approval", "Approved", "Partially Ordered"].includes(record.Status)).length,
    pendingApprovals: approvals.filter((record) => record.Status === "Assigned").length,
    poCommitmentMinor,
    receiptsDue: receiptRequests.filter((record) => record.Status === "Open" && Number(record.OpenQuantity) > 0).length,
    unmatchedInvoices: invoices.filter((record) => ["Unvalidated", "On Hold"].includes(record.Status)).length,
    openQuantity,
  };
}

export function createEditDraft(record, fields) {
  if (!record || typeof record !== "object" || !Array.isArray(fields)) throw new TypeError("record and editable fields are required");
  return Object.fromEntries(fields.map((field) => [field, record[field]]));
}

export function changedEditableFields(record, draft, fields, nullableFields = []) {
  const nullable = new Set(nullableFields);
  const patch = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(draft, field)) continue;
    const value = nullable.has(field) && draft[field] === "" ? null : draft[field];
    if (!Object.is(value, record[field])) patch[field] = value;
  }
  return patch;
}

export function receiptReturnOptions(lines = [], invoiceLines = []) {
  const invoiced = new Map();
  for (const line of invoiceLines) {
    invoiced.set(line.ReceiptLineId, (invoiced.get(line.ReceiptLineId) || 0) + Number(line.Quantity || 0));
  }
  return lines.map((line) => ({
    ...line,
    ReturnableQuantity: Math.max(0, Number(line.NetQuantity || 0) - (invoiced.get(line.ReceiptLineId) || 0)),
  }));
}

export function guardedActionEligibility(resource, record, related = {}) {
  if (resource === "purchaseOrders" && ["Draft", "Pending Approval", "Open"].includes(record.Status)) {
    const hasReceiptLineage = (related.receipts || []).length > 0;
    const hasInvoiceLineage = (related.invoices || []).length > 0;
    const blocked = hasReceiptLineage || hasInvoiceLineage;
    return {
      cancel: {
        enabled: !blocked,
        reason: blocked
          ? "Cancel unavailable because receipt or invoice lineage already exists."
          : null,
      },
    };
  }
  if (resource === "receipts" && record.Status !== "Returned") {
    const options = receiptReturnOptions(related.lines, related.invoiceLines);
    const enabled = options.some((line) => line.ReturnableQuantity > 0);
    return {
      return: {
        enabled,
        options,
        reason: enabled
          ? null
          : "Return unavailable because invoiced quantity consumes every positive receipt-line balance.",
      },
    };
  }
  return {};
}

export function safeApiPath(value) {
  const path = String(value || "").trim();
  if (!path.startsWith("/fscmRestApi/resources/11.13.18.05/")) {
    throw new TypeError("Path must use the local procurement REST base.");
  }
  if (/[\u0000-\u001f\\]/.test(path) || path.includes("..")) throw new TypeError("Path contains unsafe characters.");
  return path;
}

function quantityMilli(value, path) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)\.\d{3}$/.test(value)) {
    throw new TypeError(`${path} must be a nonnegative quantity with three decimal places.`);
  }
  const [whole, fraction] = value.split(".");
  if (whole.length > 12) throw new TypeError(`${path} exceeds the supported quantity length.`);
  return BigInt(whole) * 1000n + BigInt(fraction);
}

export function purchaseOrderConversionGroups(requisition, lines, suppliers, supplierSites) {
  if (!requisition || typeof requisition !== "object"
    || !Array.isArray(lines) || !Array.isArray(suppliers) || !Array.isArray(supplierSites)) {
    throw new TypeError("Requisition, lines, suppliers, and supplier sites are required.");
  }
  if ("Status" in requisition && !["Approved", "Partially Ordered"].includes(requisition.Status)) return [];
  const supplierById = new Map(suppliers.map((supplier) => [supplier.SupplierId, supplier]));
  const siteById = new Map(supplierSites.map((site) => [site.SupplierSiteId, site]));
  const groups = new Map();
  for (const line of lines) {
    let open;
    try { open = quantityMilli(line.OpenQuantity, "Open quantity"); } catch { continue; }
    if (open <= 0n || !["Approved", "Partially Ordered"].includes(line.Status)) continue;
    const supplier = supplierById.get(line.SupplierId);
    const site = siteById.get(line.SupplierSiteId);
    if (!supplier || !site
      || site.SupplierId !== supplier.SupplierId
      || supplier.Status !== "Active"
      || site.Status !== "Active"
      || site.PurchasingSiteFlag !== true
      || site.ProcurementBUId !== requisition.BusinessUnitId
      || supplier.CurrencyCode !== requisition.CurrencyCode
      || site.CurrencyCode !== requisition.CurrencyCode) continue;
    const key = `${supplier.SupplierId}:${site.SupplierSiteId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        SupplierId: supplier.SupplierId,
        SupplierName: supplier.Supplier,
        SupplierSiteId: site.SupplierSiteId,
        SiteCode: site.SiteCode,
        BusinessUnitId: site.ProcurementBUId,
        BusinessUnit: site.ProcurementBU,
        CurrencyCode: site.CurrencyCode,
        lines: [],
      });
    }
    groups.get(key).lines.push(line);
  }
  const result = [...groups.values()];
  for (const group of result) group.lines.sort((left, right) => left.LineNumber - right.LineNumber);
  return result.sort((left, right) => left.key.localeCompare(right.key));
}

export function buildPurchaseOrderSelection(requisition, lines, selections, suppliers, supplierSites) {
  if (!Array.isArray(selections) || !selections.length) throw new TypeError("Select at least one requisition line.");
  const groups = purchaseOrderConversionGroups(requisition, lines, suppliers, supplierSites);
  const eligible = new Map();
  for (const group of groups) {
    for (const line of group.lines) eligible.set(line.RequisitionLineId, { group, line });
  }
  const selectedGroups = new Set();
  const selectedIds = new Set();
  const normalized = selections.map((selection, index) => {
    if (!selection || typeof selection !== "object") throw new TypeError(`Selection ${index + 1} is invalid.`);
    if (selectedIds.has(selection.RequisitionLineId)) throw new TypeError("A requisition line may be selected only once.");
    selectedIds.add(selection.RequisitionLineId);
    const match = eligible.get(selection.RequisitionLineId);
    if (!match) throw new TypeError("A selected requisition line is not eligible for purchase order conversion.");
    const quantity = quantityMilli(selection.Quantity, `Selected quantity for line ${match.line.LineNumber}`);
    if (quantity <= 0n || quantity > quantityMilli(match.line.OpenQuantity, "Open quantity")) {
      throw new TypeError(`Selected quantity for line ${match.line.LineNumber} must be positive and no greater than its open quantity.`);
    }
    selectedGroups.add(match.group.key);
    return {
      RequisitionLineId: match.line.RequisitionLineId,
      Quantity: selection.Quantity,
    };
  });
  if (selectedGroups.size !== 1) {
    throw new TypeError("Selected lines must use the same supplier and supplier site.");
  }
  const group = groups.find((candidate) => candidate.key === [...selectedGroups][0]);
  if (group.BusinessUnitId !== requisition.BusinessUnitId || group.CurrencyCode !== requisition.CurrencyCode) {
    throw new TypeError("Selected lines must use the requisition business unit and currency.");
  }
  return { lines: normalized };
}

export function csvValue(value) {
  let text = value == null ? "" : String(value);
  if (typeof value !== "number" && /^[\s]*[=+\-@]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function toCsv(records, columns) {
  const lines = [columns.map((column) => csvValue(column.label)).join(",")];
  for (const record of records) lines.push(columns.map((column) => csvValue(record[column.field])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}
