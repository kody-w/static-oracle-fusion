import { readFile } from "node:fs/promises";
import { createTwin } from "../site/twin-core.mjs";

export const BASE = "/fscmRestApi/resources/11.13.18.05";

export async function loadSeed() {
  return JSON.parse(await readFile(new URL("../data/seed.json", import.meta.url), "utf8"));
}

export async function newTwin(options = {}) {
  return createTwin({
    seed: await loadSeed(),
    ...options,
  });
}

export async function json(response) {
  return response.json();
}

export async function current(twin, resource, identifier) {
  const response = await twin.fetch(`${BASE}/${resource}/${identifier}`);
  return {
    response,
    record: await response.clone().json(),
    etag: response.headers.get("etag"),
  };
}

export async function action(twin, resource, identifier, name, body, logicalId) {
  const { etag } = await current(twin, resource, identifier);
  return twin.fetch(`${BASE}/${resource}/${identifier}/action/${name}`, {
    method: "POST",
    headers: {
      "if-match": etag,
      "x-logical-request-id": logicalId,
    },
    body,
  });
}

export function createBody(seed, quantity = "2.000", price = "18.50") {
  const site = seed.resources.supplierSites[0];
  const supplier = seed.resources.suppliers.find((item) => item.SupplierId === site.SupplierId);
  const requester = seed.resources.procurementAgents.find((item) => item.BusinessUnitId === site.ProcurementBUId);
  const organizationIds = new Set(
    seed.resources.inventoryOrganizations
      .filter((item) => item.BusinessUnitId === site.ProcurementBUId)
      .map((item) => item.InventoryOrganizationId),
  );
  const location = seed.resources.deliverToLocations.find((item) => organizationIds.has(item.InventoryOrganizationId));
  return {
    Description: "Runtime deterministic requisition",
    BusinessUnitId: site.ProcurementBUId,
    RequesterId: requester.ProcurementAgentId,
    CurrencyCode: "USD",
    Justification: "Node behavior test using synthetic data.",
    lines: [{
      ItemNumber: "BRG-6205",
      ItemDescription: "Sealed radial bearing 6205",
      CategoryCode: "BEARINGS",
      Quantity: quantity,
      UOMCode: "EA",
      UnitPrice: price,
      SupplierId: supplier.SupplierId,
      SupplierSiteId: site.SupplierSiteId,
      DeliverToLocationId: location.DeliverToLocationId,
      NeedByDate: "2026-05-01T09:00:00.000Z",
    }],
  };
}

export async function createDraft(twin, seed, suffix = "draft", quantity = "2.000", price = "18.50") {
  const response = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    headers: { "x-logical-request-id": `create-${suffix}` },
    body: createBody(seed, quantity, price),
  });
  return {
    response,
    record: await response.clone().json(),
  };
}

export async function approveAll(twin, requisitionId, prefix = "approve") {
  let last;
  for (let step = 1; step <= 3; step += 1) {
    const recordResponse = await twin.fetch(`${BASE}/requisitions/${requisitionId}`);
    const record = await recordResponse.clone().json();
    if (record.Status !== "Pending Approval") return last || recordResponse;
    const tasks = await json(await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${requisitionId}&limit=20`));
    const assigned = tasks.items.find((item) => item.Status === "Assigned");
    last = await twin.fetch(`${BASE}/requisitions/${requisitionId}/action/approve`, {
      method: "POST",
      headers: {
        "if-match": recordResponse.headers.get("etag"),
        "x-logical-request-id": `${prefix}-${step}`,
      },
      body: { ActorId: assigned.AssigneeId },
    });
  }
  return last;
}

export async function makeOpenPurchaseOrder(twin, seed, prefix = "flow") {
  const { record: draft } = await createDraft(twin, seed, `${prefix}-req`, "5.000");
  await action(twin, "requisitions", draft.RequisitionHeaderId, "submit", {}, `${prefix}-submit-req`);
  await approveAll(twin, draft.RequisitionHeaderId, `${prefix}-approve-req`);
  const created = await action(twin, "requisitions", draft.RequisitionHeaderId, "createPurchaseOrder", {}, `${prefix}-create-po`);
  const po = await created.clone().json();
  await action(twin, "purchaseOrders", po.POHeaderId, "submit", {}, `${prefix}-submit-po`);
  const pending = await current(twin, "purchaseOrders", po.POHeaderId);
  const tasks = await json(await twin.fetch(`${BASE}/approvalTasks?finder=ByDocument;DocumentId=${po.POHeaderId}&limit=20`));
  const assigned = tasks.items.find((item) => item.Status === "Assigned");
  const approved = await twin.fetch(`${BASE}/purchaseOrders/${po.POHeaderId}/action/approve`, {
    method: "POST",
    headers: {
      "if-match": pending.etag,
      "x-logical-request-id": `${prefix}-approve-po`,
    },
    body: { ActorId: assigned.AssigneeId },
  });
  return {
    po: await approved.clone().json(),
    response: approved,
  };
}
