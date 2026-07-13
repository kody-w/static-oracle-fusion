import {
  createProcurementTwin,
  parseJsonStrict,
} from "./twin-core.mjs";
import {
  PAGE_SIZE,
  buildPurchaseOrderSelection,
  changedEditableFields,
  createEditDraft,
  deriveOverview,
  filterSortPage,
  formatDate,
  formatMoney,
  formatQuantity,
  guardedActionEligibility,
  purchaseOrderConversionGroups,
  safeApiPath,
  statusTone,
  toCsv,
} from "./app-helpers.mjs";

const BASE = "/fscmRestApi/resources/11.13.18.05";
const VIEW_CONFIG = Object.freeze({
  suppliers: {
    title: "Suppliers",
    resource: "suppliers",
    key: "SupplierId",
    primary: "Supplier",
    status: "Status",
    columns: [
      ["Supplier", "Supplier"],
      ["SupplierNumber", "Supplier number"],
      ["Status", "Status"],
      ["CountryCode", "Country"],
      ["CurrencyCode", "Currency"],
      ["Email", "Contact"],
    ],
  },
  requisitions: {
    title: "Requisitions",
    resource: "requisitions",
    key: "RequisitionHeaderId",
    primary: "RequisitionNumber",
    status: "Status",
    columns: [
      ["RequisitionNumber", "Requisition"],
      ["Description", "Description"],
      ["Status", "Status"],
      ["BusinessUnit", "Business unit"],
      ["Requester", "Requester"],
      ["TotalAmount", "Amount"],
      ["LastUpdateDate", "Updated"],
    ],
  },
  "purchase-orders": {
    title: "Purchase Orders",
    resource: "purchaseOrders",
    key: "POHeaderId",
    primary: "OrderNumber",
    status: "Status",
    columns: [
      ["OrderNumber", "Purchase order"],
      ["SupplierName", "Supplier"],
      ["Status", "Status"],
      ["ProcurementBU", "Business unit"],
      ["TotalAmount", "Amount"],
      ["ReceivedQuantity", "Received"],
      ["OpenQuantity", "Open"],
    ],
  },
  receiving: {
    title: "Receiving",
    resource: "receivingReceiptRequests",
    key: "ReceiptRequestId",
    primary: "OrderNumber",
    status: "Status",
    columns: [
      ["OrderNumber", "Purchase order"],
      ["SupplierName", "Supplier"],
      ["ItemNumber", "PO line"],
      ["Status", "Status"],
      ["RequestedQuantity", "Ordered"],
      ["ReceivedQuantity", "Received"],
      ["OpenQuantity", "Open"],
      ["NeedByDate", "Need by"],
    ],
  },
  invoices: {
    title: "Supplier Invoices",
    resource: "supplierInvoices",
    key: "InvoiceId",
    primary: "InvoiceNumber",
    status: "Status",
    columns: [
      ["InvoiceNumber", "Invoice"],
      ["SupplierName", "Supplier"],
      ["OrderNumber", "Purchase order"],
      ["Status", "Status"],
      ["InvoiceAmount", "Amount"],
      ["PaidAmount", "Paid"],
      ["InvoiceDate", "Invoice date"],
    ],
  },
  approvals: {
    title: "Approvals",
    resource: "approvalTasks",
    key: "ApprovalTaskId",
    primary: "DocumentNumber",
    status: "Status",
    columns: [
      ["DocumentNumber", "Document"],
      ["DocumentType", "Type"],
      ["TaskOrder", "Step"],
      ["Assignee", "Assignee"],
      ["Status", "Status"],
      ["AssignedDate", "Assigned"],
      ["CompletedDate", "Completed"],
    ],
  },
});

const DOM = Object.fromEntries([
  "workspace", "view-title", "breadcrumb", "persona-select", "overview-view",
  "records-view", "simulation-view", "metric-grid", "approval-queue",
  "receipt-queue", "flow-summary", "virtual-clock", "record-search",
  "record-sort", "subview-control", "subview-select", "new-record-button",
  "export-csv-button", "record-head", "record-body", "paging-summary",
  "previous-page", "next-page", "page-number", "record-detail", "detail-kind",
  "detail-title", "detail-status", "close-detail", "stale-banner",
  "refresh-record", "action-bar", "detail-content", "edit-footer",
  "cancel-edit", "save-edit", "command-dialog", "command-form",
  "command-dialog-title", "command-fields", "command-help", "command-submit",
  "new-requisition-dialog", "new-requisition-form", "close-new-requisition",
  "cancel-new-requisition", "confirm-dialog", "confirm-title",
  "confirm-message", "toast-region", "mobile-nav-button", "primary-nav",
  "api-form", "api-method", "api-path", "api-body", "api-etag", "api-output",
  "copy-output-button", "fault-form", "fault-type", "fault-times",
  "fault-delay", "clear-faults-button", "advance-minutes",
  "advance-time-button", "reset-button", "export-run-button",
  "replay-run-input", "digest-list",
].map((id) => [id, document.getElementById(id)]));

const state = {
  twin: null,
  view: "overview",
  records: [],
  search: "",
  sortField: null,
  sortDirection: "asc",
  page: 0,
  selected: null,
  related: Object.create(null),
  detailTab: "header",
  dirty: false,
  editDraft: Object.create(null),
  command: null,
  commandOrdinal: 1,
  lastHash: "#/overview",
  navigating: false,
  reference: Object.create(null),
};

function el(tagName, attributes = {}, ...children) {
  const element = document.createElement(tagName);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "className") element.className = value;
    else if (name === "dataset") Object.assign(element.dataset, value);
    else if (name.startsWith("on") && typeof value === "function") element.addEventListener(name.slice(2).toLowerCase(), value);
    else if (name === "text") element.textContent = value;
    else if (value === true) element.setAttribute(name, "");
    else if (value !== false && value != null) element.setAttribute(name, String(value));
  }
  for (const child of children.flat()) {
    if (child == null) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function toast(message, isError = false) {
  const item = el("div", { className: `toast${isError ? " error" : ""}`, role: "status" }, message);
  DOM["toast-region"].append(item);
  window.setTimeout(() => item.remove(), 4_500);
}

function labelFor(field) {
  return field
    .replace(/Id$/, " ID")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (value) => value.toUpperCase());
}

function valueNode(field, value) {
  if (field === "Status" || field === "MatchStatus") return el("span", { className: `status-pill ${statusTone(value)}` }, value ?? "—");
  if (/Date$/.test(field)) return document.createTextNode(formatDate(value));
  if (/Amount$/.test(field) && !/Minor$/.test(field)) return document.createTextNode(formatMoney(value));
  if (/Quantity$/.test(field)) return document.createTextNode(formatQuantity(value));
  if (typeof value === "boolean") return document.createTextNode(value ? "Yes" : "No");
  if (Array.isArray(value)) return document.createTextNode(value.join(", "));
  return document.createTextNode(value == null || value === "" ? "—" : String(value));
}

async function api(path, init = {}) {
  const response = await state.twin.fetch(path, init);
  let body = null;
  if (response.status !== 204) {
    try {
      body = await response.clone().json();
    } catch {
      body = await response.clone().text();
    }
  }
  if (!response.ok) {
    const error = new Error(body?.detail || `Request failed with ${response.status}`);
    error.status = response.status;
    error.body = body;
    error.response = response;
    throw error;
  }
  return { response, body };
}

async function fetchCollection(resource, query = "") {
  const separator = query ? `?${query}` : "?limit=500";
  const { body } = await api(`${BASE}/${resource}${separator}`);
  return body.items;
}

function configForCurrentView() {
  if (state.view !== "receiving") return VIEW_CONFIG[state.view];
  if (DOM["subview-select"].value !== "receipts") return VIEW_CONFIG.receiving;
  return {
    title: "Receiving",
    resource: "receipts",
    key: "ReceiptHeaderId",
    primary: "ReceiptNumber",
    status: "Status",
    columns: [
      ["ReceiptNumber", "Receipt"],
      ["OrderNumber", "Purchase order"],
      ["SupplierName", "Supplier"],
      ["Status", "Status"],
      ["LineCount", "Lines"],
      ["ReceiptDate", "Receipt date"],
      ["PackingSlip", "Packing slip"],
    ],
  };
}

function routeViewFromHash() {
  const token = location.hash.replace(/^#\//, "").split("/")[0] || "overview";
  return token === "simulation" || token === "overview" || token in VIEW_CONFIG ? token : "overview";
}

async function changeView(view, updateHash = true) {
  if (state.dirty && !(await confirmDiscard("Change view and discard your unsaved form changes?"))) return false;
  state.dirty = false;
  state.editDraft = Object.create(null);
  closeDetailImmediately();
  state.view = view;
  state.page = 0;
  state.search = "";
  DOM["record-search"].value = "";
  for (const link of document.querySelectorAll("[data-view]")) link.classList.toggle("active", link.dataset.view === view);
  DOM["primary-nav"].classList.remove("open");
  DOM["mobile-nav-button"].setAttribute("aria-expanded", "false");
  DOM["overview-view"].hidden = view !== "overview";
  DOM["records-view"].hidden = !(view in VIEW_CONFIG);
  DOM["simulation-view"].hidden = view !== "simulation";
  const title = view === "overview" ? "Overview" : view === "simulation" ? "Simulation / API" : VIEW_CONFIG[view].title;
  DOM["view-title"].textContent = title;
  DOM.breadcrumb.textContent = `Procurement / ${title}`;
  if (updateHash) {
    const nextHash = `#/${view}`;
    state.lastHash = nextHash;
    history.pushState({ view }, "", nextHash);
  } else state.lastHash = location.hash || "#/overview";
  if (view === "overview") renderOverview();
  else if (view === "simulation") renderDigests();
  else await loadRecords();
  DOM.workspace.focus({ preventScroll: true });
  return true;
}

async function loadRecords() {
  const config = configForCurrentView();
  state.records = await fetchCollection(config.resource, "limit=500");
  state.sortField ||= config.primary;
  if (!config.columns.some(([field]) => field === state.sortField)) state.sortField = config.primary;
  renderSortOptions(config);
  renderTable(config);
  DOM["new-record-button"].hidden = state.view !== "requisitions";
  DOM["subview-control"].hidden = state.view !== "receiving";
}

function renderSortOptions(config) {
  const current = `${state.sortField}:${state.sortDirection}`;
  const options = [];
  for (const [field, label] of config.columns) {
    options.push(el("option", { value: `${field}:asc` }, `${label} · ascending`));
    options.push(el("option", { value: `${field}:desc` }, `${label} · descending`));
  }
  DOM["record-sort"].replaceChildren(...options);
  DOM["record-sort"].value = current;
}

function renderTable(config = configForCurrentView()) {
  const withStableIds = state.records.map((record) => ({ ...record, __stableId: record[config.key] }));
  const page = filterSortPage(withStableIds, {
    search: state.search,
    sortField: state.sortField,
    direction: state.sortDirection,
    page: state.page,
    pageSize: PAGE_SIZE,
  });
  state.page = page.page;
  DOM["record-head"].replaceChildren(el("tr", {}, config.columns.map(([, label]) => el("th", { scope: "col" }, label))));
  const rows = page.items.map((record) => {
    const identifier = record[config.key];
    const row = el("tr", {
      className: state.selected?.identifier === identifier ? "selected" : "",
      dataset: { id: identifier },
    });
    config.columns.forEach(([field], index) => {
      const cell = el("td");
      if (index === 0) {
        const button = el("button", {
          type: "button",
          className: "row-select",
          onClick: () => selectRecord(config.resource, identifier),
        });
        button.append(valueNode(field, record[field]));
        cell.append(button);
      } else cell.append(valueNode(field, record[field]));
      row.append(cell);
    });
    row.addEventListener("dblclick", () => selectRecord(config.resource, identifier));
    return row;
  });
  if (!rows.length) rows.push(el("tr", {}, el("td", { colspan: String(config.columns.length), className: "empty-message" }, "No records match this view.")));
  DOM["record-body"].replaceChildren(...rows);
  const first = page.total ? page.page * PAGE_SIZE + 1 : 0;
  const last = Math.min(page.total, (page.page + 1) * PAGE_SIZE);
  DOM["paging-summary"].textContent = `${first}–${last} of ${page.total} records · 50-row paging`;
  DOM["page-number"].textContent = `Page ${page.page + 1} of ${page.pageCount}`;
  DOM["previous-page"].disabled = page.page === 0;
  DOM["next-page"].disabled = page.page + 1 >= page.pageCount;
}

function renderOverview() {
  const resources = state.twin.state().resources;
  const metrics = deriveOverview(resources);
  const cards = [
    ["Requisition backlog", String(metrics.requisitionBacklog), "Draft through approved", "requisitions"],
    ["Pending approvals", String(metrics.pendingApprovals), "Assigned simulation tasks", "approvals"],
    ["PO commitments", formatMoney(metrics.poCommitmentMinor / 100), "Open lifecycle value", "purchase-orders"],
    ["Receipts due", String(metrics.receiptsDue), "Open schedules", "receiving"],
    ["Invoice exceptions", String(metrics.unmatchedInvoices), "Unvalidated or on hold", "invoices"],
    ["Open quantity", formatQuantity(metrics.openQuantity), "Across purchase orders", "purchase-orders"],
  ];
  DOM["metric-grid"].replaceChildren(...cards.map(([label, value, detail, target]) => el("button", {
    type: "button",
    className: "metric-card",
    onClick: () => changeView(target),
  }, el("span", {}, label), el("strong", {}, value), el("small", {}, detail))));
  const approvals = resources.approvalTasks.filter((item) => item.Status === "Assigned").slice(0, 5);
  DOM["approval-queue"].replaceChildren(...(approvals.length ? approvals.map((item) => queueItem(
    item.DocumentNumber,
    `${item.DocumentType} · ${item.Assignee}`,
    item.Status,
    () => openFromOverview("approvalTasks", item.ApprovalTaskId, "approvals"),
  )) : [el("p", { className: "empty-message" }, "No assigned approval tasks.")]));
  const requests = resources.receivingReceiptRequests.filter((item) => item.Status === "Open" && Number(item.OpenQuantity) > 0).slice(0, 5);
  DOM["receipt-queue"].replaceChildren(...(requests.length ? requests.map((item) => queueItem(
    item.OrderNumber,
    `${item.SupplierName} · ${formatQuantity(item.OpenQuantity)} ${item.UOMCode}`,
    "Due",
    () => openFromOverview("receivingReceiptRequests", item.ReceiptRequestId, "receiving"),
  )) : [el("p", { className: "empty-message" }, "No open receipt requests.")]));
  const flow = [
    [resources.requisitions.length, "Requisitions"],
    [resources.purchaseOrders.length, "Purchase orders"],
    [resources.receipts.length, "Receipts"],
    [resources.supplierInvoices.length, "Invoices"],
    [resources.documentHistory.length, "History events"],
  ];
  DOM["flow-summary"].replaceChildren(...flow.map(([count, label]) => el("div", { className: "flow-step" }, el("strong", {}, String(count)), el("span", {}, label))));
  DOM["virtual-clock"].textContent = `Virtual UTC ${state.twin.now()}`;
}

function queueItem(title, detail, status, activate) {
  return el("button", { type: "button", className: "queue-item", onClick: activate },
    el("strong", {}, title),
    el("span", {}, detail),
    el("span", { className: `status-pill ${statusTone(status)}` }, status));
}

async function openFromOverview(resource, identifier, view) {
  await changeView(view);
  await selectRecord(resource, identifier);
}

async function selectRecord(resource, identifier) {
  if (state.dirty && !(await confirmDiscard("Open another record and discard your changes?"))) return;
  state.dirty = false;
  state.editDraft = Object.create(null);
  const { response, body } = await api(`${BASE}/${resource}/${identifier}`);
  state.selected = {
    resource,
    identifier,
    record: body,
    etag: response.headers.get("etag"),
  };
  state.related = Object.create(null);
  state.detailTab = "header";
  DOM["stale-banner"].hidden = true;
  await loadRelated();
  renderDetail();
  DOM["record-detail"].hidden = false;
  DOM["close-detail"].focus();
  renderTable();
}

async function loadRelated() {
  if (!state.selected) return;
  const { resource, identifier, record } = state.selected;
  const requests = [];
  const add = (name, path) => requests.push(api(path).then(({ body }) => { state.related[name] = body.items; }));
  if (resource === "requisitions") {
    add("lines", `${BASE}/requisitions/${identifier}/child/lines?limit=500`);
    add("history", `${BASE}/documentHistory?finder=ByDocument;DocumentId=${identifier}&limit=500&orderBy=Sequence:asc`);
    add("approvals", `${BASE}/approvalTasks?finder=ByDocument;DocumentId=${identifier}&limit=500&orderBy=TaskOrder:asc`);
    add("purchaseOrders", `${BASE}/purchaseOrders?q=Description='Purchase order for ${record.RequisitionNumber}'&limit=500`);
  } else if (resource === "purchaseOrders") {
    add("lines", `${BASE}/purchaseOrders/${identifier}/child/lines?limit=500&expand=schedules`);
    add("history", `${BASE}/documentHistory?finder=ByDocument;DocumentId=${identifier}&limit=500&orderBy=Sequence:asc`);
    add("approvals", `${BASE}/approvalTasks?finder=ByDocument;DocumentId=${identifier}&limit=500&orderBy=TaskOrder:asc`);
    add("receipts", `${BASE}/receipts?finder=ByPurchaseOrder;POHeaderId=${identifier}&limit=500`);
    add("invoices", `${BASE}/supplierInvoices?finder=ByPurchaseOrder;POHeaderId=${identifier}&limit=500`);
  } else if (resource === "receipts") {
    add("lines", `${BASE}/receipts/${identifier}/child/lines?limit=500`);
    add("history", `${BASE}/documentHistory?finder=ByDocument;DocumentId=${identifier}&limit=500&orderBy=Sequence:asc`);
    add("purchaseOrder", `${BASE}/purchaseOrders?q=POHeaderId='${record.POHeaderId}'&limit=1`);
    add("invoiceLines", `${BASE}/supplierInvoiceLines?q=POHeaderId='${record.POHeaderId}'&limit=500`);
  } else if (resource === "supplierInvoices") {
    add("lines", `${BASE}/supplierInvoices/${identifier}/child/lines?limit=500`);
    add("purchaseOrder", `${BASE}/purchaseOrders?q=POHeaderId='${record.POHeaderId}'&limit=1`);
  } else if (resource === "suppliers") {
    add("sites", `${BASE}/suppliers/${identifier}/child/sites?limit=500`);
    add("requisitionLines", `${BASE}/requisitionLines?q=SupplierId='${identifier}'&limit=500`);
  } else if (resource === "approvalTasks") {
    const target = record.DocumentType === "Requisition" ? "requisitions" : "purchaseOrders";
    const key = record.DocumentType === "Requisition" ? "RequisitionHeaderId" : "POHeaderId";
    add("document", `${BASE}/${target}?q=${key}='${record.DocumentId}'&limit=1`);
    add("history", `${BASE}/documentHistory?finder=ByDocument;DocumentId=${record.DocumentId}&limit=500&orderBy=Sequence:asc`);
  } else if (resource === "receivingReceiptRequests") {
    add("purchaseOrder", `${BASE}/purchaseOrders?q=POHeaderId='${record.POHeaderId}'&limit=1`);
  }
  await Promise.all(requests);
}

function recordTitle(resource, record) {
  const fields = {
    suppliers: "Supplier",
    requisitions: "RequisitionNumber",
    purchaseOrders: "OrderNumber",
    receivingReceiptRequests: "OrderNumber",
    receipts: "ReceiptNumber",
    supplierInvoices: "InvoiceNumber",
    approvalTasks: "DocumentNumber",
  };
  return record[fields[resource]] || "Record details";
}

function renderDetail() {
  if (!state.selected) return;
  const { resource, record } = state.selected;
  DOM["detail-kind"].textContent = labelFor(resource);
  DOM["detail-title"].textContent = recordTitle(resource, record);
  DOM["detail-status"].replaceChildren(record.Status ? el("span", { className: `status-pill ${statusTone(record.Status)}` }, record.Status) : document.createTextNode(""));
  for (const tab of document.querySelectorAll(".detail-tabs [role='tab']")) tab.setAttribute("aria-selected", String(tab.dataset.tab === state.detailTab));
  renderActionBar();
  if (state.detailTab === "header") renderHeaderTab();
  else if (state.detailTab === "lines") renderCardList(state.related.lines || state.related.sites || [], "No line or site records.");
  else if (state.detailTab === "history") renderCardList(state.related.history || state.related.approvals || [], "No workflow history.");
  else renderRelatedTab();
  DOM["edit-footer"].hidden = !state.dirty;
}

function editableFields() {
  if (!state.selected) return [];
  if (state.selected.resource === "suppliers" && state.selected.record.Status !== "Inactive") return ["Supplier", "CountryCode", "CurrencyCode", "Email", "Phone"];
  if (state.selected.resource === "requisitions" && state.selected.record.Status === "Draft") return ["Description", "Justification"];
  return [];
}

function renderHeaderTab() {
  const { record } = state.selected;
  const excluded = new Set(["links"]);
  const editable = new Set(editableFields());
  const pairs = [];
  for (const [field, value] of Object.entries(record)) {
    if (excluded.has(field)) continue;
    const pair = el("div", { className: `field-pair${String(value || "").length > 55 ? " wide" : ""}` }, el("dt", {}, labelFor(field)));
    const description = el("dd");
    if (state.dirty && editable.has(field)) {
      const input = el("input", { name: field, value: state.editDraft[field] ?? "" });
      input.addEventListener("input", () => {
        state.editDraft[field] = field === "Justification" && input.value === "" ? null : input.value;
      });
      description.append(input);
    } else description.append(valueNode(field, value));
    pair.append(description);
    pairs.push(pair);
  }
  DOM["detail-content"].replaceChildren(el("dl", { className: "field-grid" }, pairs));
}

function renderCardList(records, emptyText) {
  if (!records.length) {
    DOM["detail-content"].replaceChildren(el("p", { className: "empty-message" }, emptyText));
    return;
  }
  DOM["detail-content"].replaceChildren(...records.map((record) => {
    const primaryEntry = Object.entries(record).find(([field]) => /(Number|Description|ItemNumber|Action|SiteCode|Status)$/.test(field)) || Object.entries(record)[0];
    const status = record.Status || record.ToStatus || record.MatchStatus;
    const details = Object.entries(record)
      .filter(([field, value]) => field !== primaryEntry[0] && value != null && typeof value !== "object" && !/Id$/.test(field))
      .slice(0, 4)
      .map(([field, value]) => `${labelFor(field)}: ${/Date$/.test(field) ? formatDate(value) : value}`)
      .join(" · ");
    return el("article", { className: "related-card" },
      el("strong", {}, String(primaryEntry[1] ?? "Record")),
      status ? el("span", { className: `status-pill ${statusTone(status)}` }, status) : null,
      el("small", {}, details));
  }));
}

function renderRelatedTab() {
  const groups = Object.entries(state.related).filter(([name]) => !["lines", "history", "sites"].includes(name));
  if (!groups.length) {
    DOM["detail-content"].replaceChildren(el("p", { className: "empty-message" }, "No related records in this compatibility subset."));
    return;
  }
  const nodes = [];
  for (const [name, records] of groups) {
    nodes.push(el("h2", {}, labelFor(name)));
    if (!records.length) nodes.push(el("p", { className: "empty-message" }, `No ${labelFor(name).toLowerCase()}.`));
    else {
      for (const record of records.slice(0, 20)) {
        const text = record.DocumentNumber || record.OrderNumber || record.InvoiceNumber || record.RequisitionNumber || record.Status || "Related record";
        nodes.push(el("article", { className: "related-card" }, el("strong", {}, String(text)), el("small", {}, record.Status || record.Action || "")));
      }
    }
  }
  DOM["detail-content"].replaceChildren(...nodes);
}

function actionButton(label, action, style = "secondary-button", eligibility = { enabled: true }) {
  const enabled = eligibility?.enabled !== false;
  const explanationId = `guard-${action}-explanation`;
  const button = el("button", {
    type: "button",
    className: style,
    disabled: !enabled,
    "aria-disabled": String(!enabled),
    "aria-describedby": !enabled && eligibility.reason ? explanationId : null,
    title: !enabled ? eligibility.reason : null,
    onClick: enabled ? () => openCommand(action) : null,
  }, label);
  if (enabled || !eligibility.reason) return button;
  return el("span", { className: "guarded-action" },
    button,
    el("span", { id: explanationId, className: "action-explanation", role: "note" }, eligibility.reason));
}

function renderActionBar() {
  const nodes = [];
  if (state.dirty) {
    DOM["action-bar"].replaceChildren();
    return;
  }
  const { resource, record } = state.selected;
  const guarded = guardedActionEligibility(resource, record, state.related);
  if (editableFields().length && !state.dirty) nodes.push(el("button", { type: "button", className: "secondary-button", onClick: beginEdit }, "Edit"));
  if (resource === "requisitions") {
    if (record.Status === "Draft") nodes.push(actionButton("Submit", "submit", "primary-button"));
    if (record.Status === "Pending Approval") {
      const active = (state.related.approvals || []).find((task) => task.Status === "Assigned");
      if (active?.AssigneeId === DOM["persona-select"].value) {
        nodes.push(actionButton("Approve", "approve", "primary-button"), actionButton("Reject", "reject", "danger-button"));
      }
      nodes.push(actionButton("Withdraw", "withdraw"));
    }
    if (["Approved", "Partially Ordered"].includes(record.Status) && (state.related.lines || []).some((line) => Number(line.OpenQuantity) > 0)) nodes.push(actionButton("Create purchase order", "createPurchaseOrder", "primary-button"));
  } else if (resource === "purchaseOrders") {
    if (record.Status === "Draft") nodes.push(actionButton("Submit", "submit", "primary-button"), actionButton("Cancel", "cancel", "danger-button", guarded.cancel));
    if (record.Status === "Pending Approval") {
      const active = (state.related.approvals || []).find((task) => task.Status === "Assigned");
      if (active?.AssigneeId === DOM["persona-select"].value) nodes.push(actionButton("Approve", "approve", "primary-button"));
      nodes.push(actionButton("Cancel", "cancel", "danger-button", guarded.cancel));
    }
    if (record.Status === "Open") nodes.push(actionButton("Receive", "receive", "primary-button"), actionButton("Close", "close"), actionButton("Cancel", "cancel", "danger-button", guarded.cancel));
  } else if (resource === "receipts") {
    if (record.Status !== "Returned") nodes.push(actionButton("Return receipt", "return", "danger-button", guarded.return));
    nodes.push(el("button", { type: "button", className: "secondary-button", onClick: () => openRelatedDocument("purchaseOrders", record.POHeaderId, "purchase-orders") }, "Open purchase order"));
  } else if (resource === "supplierInvoices" || resource === "receivingReceiptRequests") {
    nodes.push(el("button", { type: "button", className: "secondary-button", onClick: () => openRelatedDocument("purchaseOrders", record.POHeaderId, "purchase-orders") }, "Open purchase order"));
  } else if (resource === "approvalTasks") {
    const targetResource = record.DocumentType === "Requisition" ? "requisitions" : "purchaseOrders";
    const targetView = record.DocumentType === "Requisition" ? "requisitions" : "purchase-orders";
    nodes.push(el("button", { type: "button", className: "primary-button", onClick: () => openRelatedDocument(targetResource, record.DocumentId, targetView) }, "Open document"));
  }
  DOM["action-bar"].replaceChildren(...nodes);
}

async function openRelatedDocument(resource, identifier, view) {
  await changeView(view);
  await selectRecord(resource, identifier);
}

function beginEdit() {
  state.editDraft = createEditDraft(state.selected.record, editableFields());
  state.dirty = true;
  renderDetail();
  DOM["detail-content"].querySelector("input")?.focus();
}

async function saveEdit() {
  try {
    const patchBody = changedEditableFields(
      state.selected.record,
      state.editDraft,
      editableFields(),
      ["Justification"],
    );
    if (!Object.keys(patchBody).length) {
      cancelEdit();
      toast("No editable fields changed.");
      return;
    }
    const { response, body: result } = await api(`${BASE}/${state.selected.resource}/${state.selected.identifier}`, {
      method: "PATCH",
      headers: {
        "if-match": state.selected.etag,
        "x-logical-request-id": `ui-patch-${state.commandOrdinal++}`,
      },
      body: patchBody,
    });
    state.selected.record = result;
    state.selected.etag = response.headers.get("etag");
    state.dirty = false;
    state.editDraft = Object.create(null);
    await loadRelated();
    await loadRecords();
    renderDetail();
    toast("Record saved.");
  } catch (error) {
    handleMutationError(error);
  }
}

function cancelEdit() {
  state.dirty = false;
  state.editDraft = Object.create(null);
  renderDetail();
}

function addCommandField(name, label, options = {}) {
  const wrapper = el("label", {}, label);
  let control;
  if (options.choices) {
    control = el("select", { name });
    control.append(...options.choices.map(([value, text]) => el("option", { value }, text)));
  } else {
    control = el(options.multiline ? "textarea" : "input", {
      name,
      required: options.required || false,
      value: options.value ?? "",
      rows: options.multiline ? "3" : null,
    });
  }
  wrapper.append(control);
  DOM["command-fields"].append(wrapper);
  return control;
}

function openCommand(action) {
  state.command = { action };
  DOM["command-dialog-title"].textContent = {
    submit: "Submit document",
    approve: "Approve document",
    reject: "Reject document",
    withdraw: "Withdraw requisition",
    createPurchaseOrder: "Create purchase order",
    cancel: "Cancel purchase order",
    close: "Close purchase order",
    receive: "Receive purchase order",
    return: "Return receipt",
  }[action] || action;
  DOM["command-fields"].replaceChildren();
  DOM["command-help"].textContent = "Commands run only in this in-memory simulator and require the selected record ETag.";
  if (["reject", "withdraw", "cancel", "close", "return"].includes(action)) addCommandField("Reason", action === "reject" ? "Decision comment" : "Reason", { required: ["reject", "cancel", "close", "return"].includes(action), multiline: true });
  if (action === "approve") addCommandField("Comment", "Approval comment (optional)", { multiline: true });
  if (action === "close") addCommandField("Mode", "Close mode", { choices: [["FINAL", "Final close (requires zero open quantity)"], ["RECEIVING", "Close for receiving"]] });
  if (action === "createPurchaseOrder") {
    const groups = purchaseOrderConversionGroups(
      state.selected.record,
      state.related.lines || [],
      state.reference.suppliers,
      state.reference.supplierSites,
    );
    if (!groups.length) {
      toast("No requisition line is eligible for purchase order conversion.", true);
      return;
    }
    state.command.conversionGroups = groups;
    groups.forEach((group, groupIndex) => {
      const fieldset = el("fieldset", { className: "po-conversion-group" },
        el("legend", {}, `${group.SupplierName} · ${group.SiteCode}`),
        el("p", { className: "field-help" }, `${group.BusinessUnit} · ${group.CurrencyCode}`));
      group.lines.forEach((line) => {
        const selected = groupIndex === 0;
        const quantity = el("input", {
          name: `Quantity:${line.RequisitionLineId}`,
          value: line.OpenQuantity,
          pattern: "(?:0|[1-9]\\d*)\\.\\d{3}",
          required: true,
          disabled: !selected,
          "aria-label": `Selected quantity for requisition line ${line.LineNumber}`,
        });
        const checkbox = el("input", {
          type: "checkbox",
          name: "RequisitionLineId",
          value: line.RequisitionLineId,
          checked: selected,
          "aria-label": `Select requisition line ${line.LineNumber}`,
        });
        checkbox.addEventListener("change", () => { quantity.disabled = !checkbox.checked; });
        fieldset.append(el("div", { className: "po-conversion-line" },
          el("label", {}, checkbox, el("span", {}, `Line ${line.LineNumber} · ${line.ItemNumber} · open ${line.OpenQuantity} ${line.UOMCode}`)),
          el("label", {}, "Selected quantity", quantity)));
      });
      DOM["command-fields"].append(fieldset);
    });
    DOM["command-help"].textContent = "Select one or more eligible lines from a single supplier/site group. Quantities may split an open requisition line.";
  }
  if (action === "receive") {
    const openLines = (state.related.lines || []).filter((line) => Number(line.OpenQuantity) > 0);
    if (!openLines.length) {
      toast("No open purchase order line is available.", true);
      return;
    }
    addCommandField("LineId", "Purchase order line", { choices: openLines.map((line) => [line.POLineId, `${line.LineNumber} · ${line.ItemNumber} · open ${line.OpenQuantity} ${line.UOMCode}`]) });
    addCommandField("Quantity", "Receipt quantity", { required: true, value: "1.000" });
    addCommandField("PackingSlip", "Packing slip (optional)");
  }
  if (action === "return") {
    const returnable = (
      guardedActionEligibility("receipts", state.selected.record, state.related)
        .return?.options || []
    ).filter((line) => line.ReturnableQuantity > 0);
    if (!returnable.length) {
      toast("No uninvoiced receipt-line quantity is returnable.", true);
      return;
    }
    addCommandField("LineId", "Receipt line", { choices: returnable.map((line) => [line.ReceiptLineId, `${line.LineNumber} · ${line.ItemNumber} · returnable ${line.ReturnableQuantity.toFixed(3)} ${line.UOMCode}`]) });
    addCommandField("Quantity", "Return quantity", { required: true, value: "1.000" });
  }
  DOM["command-dialog"].showModal();
}

async function executeCommand(formData) {
  const { action } = state.command;
  const { resource, identifier, record } = state.selected;
  try {
    let body = {};
    if (action === "approve") body = { ActorId: DOM["persona-select"].value, ...(formData.get("Comment") ? { Comment: formData.get("Comment") } : {}) };
    else if (action === "reject") body = { ActorId: DOM["persona-select"].value, Comment: formData.get("Reason") };
    else if (action === "withdraw") body = formData.get("Reason") ? { Comment: formData.get("Reason") } : {};
    else if (action === "createPurchaseOrder") {
      body = buildPurchaseOrderSelection(
        record,
        state.related.lines || [],
        formData.getAll("RequisitionLineId").map((lineId) => ({
          RequisitionLineId: lineId,
          Quantity: formData.get(`Quantity:${lineId}`),
        })),
        state.reference.suppliers,
        state.reference.supplierSites,
      );
    } else if (action === "cancel") body = { Reason: formData.get("Reason") };
    else if (action === "close") body = { Reason: formData.get("Reason"), Mode: formData.get("Mode") };
    else if (action === "receive") {
      const line = state.related.lines.find((item) => item.POLineId === formData.get("LineId"));
      const schedule = line.schedules.items[0];
      body = {
        InventoryOrganizationId: schedule.InventoryOrganizationId,
        ...(formData.get("PackingSlip") ? { PackingSlip: formData.get("PackingSlip") } : {}),
        lines: [{ POLineId: line.POLineId, Quantity: formData.get("Quantity"), UOMCode: line.UOMCode }],
      };
    } else if (action === "return") {
      const line = state.related.lines.find((item) => item.ReceiptLineId === formData.get("LineId"));
      body = { Reason: formData.get("Reason"), lines: [{ ReceiptLineId: line.ReceiptLineId, Quantity: formData.get("Quantity"), UOMCode: line.UOMCode }] };
    }
    const { response, body: result } = await api(`${BASE}/${resource}/${identifier}/action/${action}`, {
      method: "POST",
      headers: {
        "if-match": state.selected.etag,
        "x-logical-request-id": `ui-${action}-${state.commandOrdinal++}`,
      },
      body,
    });
    DOM["command-dialog"].close();
    const resultResource = action === "createPurchaseOrder" ? "purchaseOrders" : action === "receive" ? "receipts" : resource;
    const resultId = result?.POHeaderId || result?.ReceiptHeaderId || identifier;
    if (action === "createPurchaseOrder") {
      await changeView("purchase-orders");
      await selectRecord(resultResource, resultId);
    } else if (action === "receive") {
      DOM["subview-select"].value = "receipts";
      await changeView("receiving");
      await loadRecords();
      await selectRecord(resultResource, resultId);
    } else {
      state.selected.record = result;
      state.selected.etag = response.headers.get("etag");
      await loadRelated();
      await loadRecords();
      renderDetail();
    }
    renderOverview();
    toast(`${DOM["command-dialog-title"].textContent} completed.`);
  } catch (error) {
    handleMutationError(error);
  }
}

function handleMutationError(error) {
  if (error.status === 412) DOM["stale-banner"].hidden = false;
  toast(error.message || "The command failed.", true);
}

async function refreshSelected() {
  if (!state.selected) return;
  await selectRecord(state.selected.resource, state.selected.identifier);
  DOM["stale-banner"].hidden = true;
  toast("Record refreshed.");
}

async function closeDetail() {
  if (state.dirty && !(await confirmDiscard("Close this record and discard your changes?"))) return;
  state.dirty = false;
  closeDetailImmediately();
  renderTable();
}

function closeDetailImmediately() {
  state.selected = null;
  state.related = Object.create(null);
  DOM["record-detail"].hidden = true;
}

function confirmDiscard(message) {
  DOM["confirm-message"].textContent = message;
  DOM["confirm-dialog"].showModal();
  return new Promise((resolve) => {
    const finish = () => {
      DOM["confirm-dialog"].removeEventListener("close", finish);
      resolve(DOM["confirm-dialog"].returnValue === "confirm");
    };
    DOM["confirm-dialog"].addEventListener("close", finish);
  });
}

function populateReferenceControls() {
  DOM["persona-select"].replaceChildren(...state.reference.procurementAgents.map((agent) => el("option", { value: agent.ProcurementAgentId }, `${agent.DisplayName} · ${agent.Role}`)));
  const form = DOM["new-requisition-form"].elements;
  form.BusinessUnitId.replaceChildren(...state.reference.businessUnits.map((record) => el("option", { value: record.BusinessUnitId }, record.BusinessUnitName)));
  form.SupplierId.replaceChildren(...state.reference.suppliers.map((record) => el("option", { value: record.SupplierId }, `${record.SupplierNumber} · ${record.Supplier}`)));
  const templates = new Map();
  for (const line of state.reference.requisitionLines) if (!templates.has(line.ItemNumber)) templates.set(line.ItemNumber, line);
  state.reference.itemTemplates = templates;
  form.ItemTemplate.replaceChildren(...[...templates.values()].map((line) => el("option", { value: line.ItemNumber }, `${line.ItemNumber} · ${line.ItemDescription}`)));
  updateSiteOptions();
}

function updateSiteOptions() {
  const form = DOM["new-requisition-form"].elements;
  const supplierId = form.SupplierId.value;
  const businessUnitId = form.BusinessUnitId.value;
  let sites = state.reference.supplierSites.filter((site) => site.SupplierId === supplierId && site.ProcurementBUId === businessUnitId && site.Status === "Active");
  if (!sites.length) sites = state.reference.supplierSites.filter((site) => site.SupplierId === supplierId && site.Status === "Active");
  form.SupplierSiteId.replaceChildren(...sites.map((site) => el("option", { value: site.SupplierSiteId }, `${site.SiteCode} · ${site.ProcurementBU}`)));
  if (sites[0] && sites[0].ProcurementBUId !== businessUnitId) form.BusinessUnitId.value = sites[0].ProcurementBUId;
  const finalBusinessUnitId = form.BusinessUnitId.value;
  const previousRequester = form.RequesterId.value;
  const requesters = state.reference.procurementAgents.filter((agent) => agent.ActiveFlag && agent.BusinessUnitId === finalBusinessUnitId);
  form.RequesterId.replaceChildren(...requesters.map((record) => el("option", { value: record.ProcurementAgentId }, record.DisplayName)));
  if (requesters.some((item) => item.ProcurementAgentId === previousRequester)) form.RequesterId.value = previousRequester;
  const organizationIds = new Set(
    state.reference.inventoryOrganizations
      .filter((organization) => organization.BusinessUnitId === finalBusinessUnitId)
      .map((organization) => organization.InventoryOrganizationId),
  );
  const previousLocation = form.DeliverToLocationId.value;
  const locations = state.reference.deliverToLocations.filter((location) => organizationIds.has(location.InventoryOrganizationId));
  form.DeliverToLocationId.replaceChildren(...locations.map((record) => el("option", { value: record.DeliverToLocationId }, `${record.LocationCode} · ${record.LocationName}`)));
  if (locations.some((item) => item.DeliverToLocationId === previousLocation)) form.DeliverToLocationId.value = previousLocation;
}

async function createRequisition(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const values = new FormData(form);
  const template = state.reference.itemTemplates.get(values.get("ItemTemplate"));
  const supplier = state.reference.suppliers.find((item) => item.SupplierId === values.get("SupplierId"));
  try {
    const { body } = await api(`${BASE}/requisitions`, {
      method: "POST",
      headers: { "x-logical-request-id": `ui-create-requisition-${state.commandOrdinal++}` },
      body: {
        Description: values.get("Description"),
        BusinessUnitId: values.get("BusinessUnitId"),
        RequesterId: values.get("RequesterId"),
        CurrencyCode: "USD",
        ...(values.get("Justification") ? { Justification: values.get("Justification") } : {}),
        lines: [{
          ItemNumber: template.ItemNumber,
          ItemDescription: template.ItemDescription,
          CategoryCode: template.CategoryCode,
          Quantity: values.get("Quantity"),
          UOMCode: template.UOMCode,
          UnitPrice: template.UnitPrice,
          SupplierId: supplier.SupplierId,
          SupplierSiteId: values.get("SupplierSiteId"),
          DeliverToLocationId: values.get("DeliverToLocationId"),
          NeedByDate: values.get("NeedByDate"),
        }],
      },
    });
    DOM["new-requisition-dialog"].close();
    form.reset();
    populateReferenceControls();
    await loadRecords();
    await selectRecord("requisitions", body.RequisitionHeaderId);
    toast("Draft requisition created atomically.");
  } catch (error) {
    toast(error.message, true);
  }
}

function downloadJson(filename, value) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = el("a", { href: url, download: filename });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function downloadText(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = el("a", { href: url, download: filename });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function renderDigests() {
  if (!state.twin) return;
  const entries = [
    ["Virtual UTC", state.twin.now()],
    ["Reset generation", String(state.twin.generation)],
    ["State SHA-256", state.twin.stateDigest()],
    ["Content SHA-256", state.twin.contentDigest()],
    ["Trace SHA-256", state.twin.traceDigest()],
  ];
  DOM["digest-list"].replaceChildren(...entries.map(([name, value]) => el("div", {}, el("dt", {}, name), el("dd", { title: value }, value))));
  DOM["virtual-clock"].textContent = `Virtual UTC ${state.twin.now()}`;
}

async function sendComposedRequest(event) {
  event.preventDefault();
  try {
    const path = safeApiPath(DOM["api-path"].value);
    const method = DOM["api-method"].value;
    const headers = { "x-logical-request-id": `composer-${state.commandOrdinal++}` };
    if (DOM["api-etag"].value.trim()) headers["if-match"] = DOM["api-etag"].value.trim();
    const init = { method, headers };
    if (method !== "GET" && DOM["api-body"].value.trim()) init.body = DOM["api-body"].value;
    const response = await state.twin.fetch(path, init);
    const raw = await response.clone().text();
    let formatted = raw;
    try { formatted = JSON.stringify(parseJsonStrict(raw), null, 2); } catch { /* preserve malformed text */ }
    DOM["api-output"].textContent = `HTTP ${response.status} ${response.statusText}\nETag: ${response.headers.get("etag") || "—"}\nRequest ID: ${response.headers.get("x-request-id") || "—"}\n\n${formatted || "(empty body)"}`;
    if (response.headers.get("etag")) DOM["api-etag"].value = response.headers.get("etag");
    if (method !== "GET" && response.ok && state.view in VIEW_CONFIG) await loadRecords();
    renderDigests();
  } catch (error) {
    DOM["api-output"].textContent = `${error.name}: ${error.message}`;
    toast(error.message, true);
    renderDigests();
  }
}

async function replayFile(file) {
  if (!file) return;
  try {
    const run = parseJsonStrict(await file.text());
    await state.twin.replay(run);
    state.selected = null;
    DOM["record-detail"].hidden = true;
    if (state.view in VIEW_CONFIG) await loadRecords();
    renderOverview();
    renderDigests();
    toast("Run replayed with matching canonical digests.");
  } catch (error) {
    toast(`Replay failed: ${error.message}`, true);
  } finally {
    DOM["replay-run-input"].value = "";
  }
}

function wireEvents() {
  for (const link of document.querySelectorAll("[data-view]")) link.addEventListener("click", async (event) => {
    event.preventDefault();
    await changeView(link.dataset.view);
  });
  for (const button of document.querySelectorAll("[data-go]")) button.addEventListener("click", () => changeView(button.dataset.go));
  DOM["mobile-nav-button"].addEventListener("click", () => {
    const open = DOM["primary-nav"].classList.toggle("open");
    DOM["mobile-nav-button"].setAttribute("aria-expanded", String(open));
  });
  DOM["record-search"].addEventListener("input", () => {
    state.search = DOM["record-search"].value;
    state.page = 0;
    renderTable();
  });
  DOM["record-sort"].addEventListener("change", () => {
    [state.sortField, state.sortDirection] = DOM["record-sort"].value.split(":");
    state.page = 0;
    renderTable();
  });
  DOM["previous-page"].addEventListener("click", () => { state.page = Math.max(0, state.page - 1); renderTable(); });
  DOM["next-page"].addEventListener("click", () => { state.page += 1; renderTable(); });
  DOM["subview-select"].addEventListener("change", () => { state.page = 0; state.selected = null; DOM["record-detail"].hidden = true; loadRecords().catch((error) => toast(error.message, true)); });
  DOM["new-record-button"].addEventListener("click", () => DOM["new-requisition-dialog"].showModal());
  DOM["close-new-requisition"].addEventListener("click", () => DOM["new-requisition-dialog"].close());
  DOM["cancel-new-requisition"].addEventListener("click", () => DOM["new-requisition-dialog"].close());
  DOM["new-requisition-form"].addEventListener("submit", createRequisition);
  DOM["new-requisition-form"].elements.SupplierId.addEventListener("change", updateSiteOptions);
  DOM["new-requisition-form"].elements.BusinessUnitId.addEventListener("change", updateSiteOptions);
  DOM["export-csv-button"].addEventListener("click", () => {
    const config = configForCurrentView();
    downloadText(`${config.resource}.csv`, toCsv(state.records, config.columns.map(([field, label]) => ({ field, label }))), "text/csv");
  });
  DOM["close-detail"].addEventListener("click", closeDetail);
  DOM["refresh-record"].addEventListener("click", refreshSelected);
  DOM["cancel-edit"].addEventListener("click", cancelEdit);
  DOM["save-edit"].addEventListener("click", saveEdit);
  for (const tab of document.querySelectorAll(".detail-tabs [role='tab']")) tab.addEventListener("click", () => {
    state.detailTab = tab.dataset.tab;
    renderDetail();
  });
  DOM["persona-select"].addEventListener("change", () => {
    renderActionBar();
    toast("Simulation persona changed. This does not grant authorization.");
  });
  DOM["command-form"].addEventListener("submit", (event) => {
    event.preventDefault();
    if (event.submitter?.value === "cancel") {
      DOM["command-dialog"].close();
      return;
    }
    if (!event.currentTarget.reportValidity()) return;
    executeCommand(new FormData(event.currentTarget));
  });
  DOM["api-form"].addEventListener("submit", sendComposedRequest);
  DOM["copy-output-button"].addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(DOM["api-output"].textContent);
      toast("Output copied.");
    } catch {
      toast("Clipboard access is unavailable; select the output manually.", true);
    }
  });
  DOM["fault-form"].addEventListener("submit", (event) => {
    event.preventDefault();
    const type = DOM["fault-type"].value;
    const plan = {
      type,
      times: Number(DOM["fault-times"].value),
      ...(type === "delay" || type === "timeout" ? { delayMs: Number(DOM["fault-delay"].value) } : {}),
      ...(type === "429" ? { retryAfterMs: Number(DOM["fault-delay"].value) } : {}),
    };
    try {
      state.twin.setFaultPlan([plan]);
      renderDigests();
      toast(`${type} fault plan applied.`);
    } catch (error) {
      toast(error.message, true);
    }
  });
  DOM["clear-faults-button"].addEventListener("click", () => { state.twin.clearFaults(); renderDigests(); toast("Fault plan cleared."); });
  DOM["advance-time-button"].addEventListener("click", () => {
    try {
      state.twin.advanceTime(Number(DOM["advance-minutes"].value) * 60_000);
      renderOverview();
      renderDigests();
      toast("Virtual UTC advanced.");
    } catch (error) { toast(error.message, true); }
  });
  DOM["reset-button"].addEventListener("click", async () => {
    if (!(await confirmDiscard("Reset all in-memory writes, faults, and ETags to the committed seed?"))) return;
    state.twin.reset();
    closeDetailImmediately();
    if (state.view in VIEW_CONFIG) await loadRecords();
    renderOverview();
    renderDigests();
    toast("Runtime reset. The reset generation changed, so prior ETags are stale.");
  });
  DOM["export-run-button"].addEventListener("click", () => downloadJson("procurement-lab-run.json", state.twin.exportRun()));
  DOM["replay-run-input"].addEventListener("change", () => replayFile(DOM["replay-run-input"].files[0]));
  window.addEventListener("hashchange", async () => {
    if (state.navigating) return;
    const target = routeViewFromHash();
    if (target === state.view) return;
    if (state.dirty && !(await confirmDiscard("Follow browser history and discard your changes?"))) {
      state.navigating = true;
      history.replaceState({ view: state.view }, "", state.lastHash);
      state.navigating = false;
      return;
    }
    await changeView(target, false);
  });
  window.addEventListener("beforeunload", (event) => {
    if (!state.dirty) return;
    event.preventDefault();
    event.returnValue = "";
  });
}

async function initialize() {
  try {
    const seedResponse = await fetch("./data/seed.json", { cache: "no-store" });
    if (!seedResponse.ok) throw new Error(`Seed request failed with ${seedResponse.status}`);
    const seed = await seedResponse.json();
    state.twin = createProcurementTwin({
      seed,
      retry: { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 5_000 },
    });
    const resources = state.twin.state().resources;
    for (const name of ["procurementAgents", "businessUnits", "inventoryOrganizations", "suppliers", "supplierSites", "deliverToLocations", "requisitionLines"]) state.reference[name] = resources[name];
    populateReferenceControls();
    wireEvents();
    const initial = routeViewFromHash();
    history.replaceState({ view: initial }, "", `#/${initial}`);
    await changeView(initial, false);
    renderOverview();
    renderDigests();
  } catch (error) {
    DOM["api-output"].textContent = `Initialization failed: ${error.message}`;
    toast(`The deterministic lab could not start: ${error.message}`, true);
    console.error("Static Procurement Cloud Lab initialization failed", error);
  }
}

initialize();
