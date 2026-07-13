import assert from "node:assert/strict";
import test from "node:test";
import { createTwin } from "../site/twin-core.mjs";
import { BASE, createBody, createDraft, loadSeed, newTwin } from "./helpers.mjs";

test("collections and records use Oracle-style envelopes, links, and ETags", async () => {
  const twin = await newTwin();
  const response = await twin.fetch(`${BASE}/suppliers?limit=2&offset=1&orderBy=SupplierNumber:asc`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ["count", "hasMore", "items", "limit", "links", "offset"]);
  assert.equal(body.count, 2);
  assert.equal(body.limit, 2);
  assert.equal(body.offset, 1);
  assert.equal(body.hasMore, true);
  assert.match(body.links[0].href, /^https:\/\/erp\.meridiangrove\.example\//);
  assert.match(body.links.find((link) => link.rel === "next").href, /orderBy=SupplierNumber%3Aasc/);
  assert.match(body.links.find((link) => link.rel === "next").href, /offset=3/);
  const recordResponse = await twin.fetch(`${BASE}/suppliers/${body.items[0].SupplierId}`);
  assert.match(recordResponse.headers.get("etag"), /^W\/"g0-r1-[0-9a-f]{16}"$/);
  assert.equal((await recordResponse.json()).links[0].kind, "item");
});

test("fields, onlyData, one-level expand, typed q, orderBy, and finder compose", async () => {
  const twin = await newTwin();
  let response = await twin.fetch(`${BASE}/requisitions?fields=RequisitionNumber,Status&onlyData=true&limit=3&orderBy=RequisitionNumber:desc`);
  let body = await response.json();
  assert.equal(body.items.length, 3);
  assert.deepEqual(Object.keys(body.items[0]).sort(), ["RequisitionNumber", "Status"]);
  assert.equal("links" in body, false);
  assert.ok(body.items[0].RequisitionNumber > body.items[1].RequisitionNumber);

  response = await twin.fetch(`${BASE}/requisitions?q=Status='Ordered'%20AND%20TotalAmount%3E=100.00%20OR%20Status='Rejected'&limit=100`);
  body = await response.json();
  assert.ok(body.items.length >= 8);
  assert.ok(body.items.every((item) => item.Status === "Rejected" || (item.Status === "Ordered" && Number(item.TotalAmount) >= 100)));

  response = await twin.fetch(`${BASE}/requisitions?finder=ByDocumentNumber;RequisitionNumber=REQ-MG-2026-0001&expand=lines&limit=1`);
  body = await response.json();
  assert.equal(body.count, 1);
  assert.ok(body.items[0].lines.items.length >= 2);
  assert.equal(body.items[0].lines.items[0].RequisitionHeaderId, body.items[0].RequisitionHeaderId);

  const assigned = (await twin.state().resources.approvalTasks.find((item) => item.Status === "Assigned"));
  response = await twin.fetch(`${BASE}/approvalTasks?finder=PendingForAssignee;AssigneeId=${assigned.AssigneeId}&limit=100`);
  body = await response.json();
  assert.ok(body.items.length > 0);
  assert.ok(body.items.every((item) => item.Status === "Assigned" && item.AssigneeId === assigned.AssigneeId));
});

test("datetime q comparisons and ordering treat offset-equivalent instants as equal", async () => {
  const seed = await loadSeed();
  const instant = seed.resources.suppliers[0].CreationDate;
  const milliseconds = Date.parse(instant);
  const minusFour = `${new Date(milliseconds - 4 * 60 * 60 * 1000).toISOString().slice(0, -1)}-04:00`;
  const plusFiveThirty = `${new Date(milliseconds + 330 * 60 * 1000).toISOString().slice(0, -1)}+05:30`;
  seed.resources.suppliers[0].CreationDate = minusFour;
  seed.resources.suppliers[1].CreationDate = instant;
  const twin = createTwin({ seed });

  let response = await twin.fetch(`${BASE}/suppliers?q=${encodeURIComponent(`CreationDate='${plusFiveThirty}'`)}&limit=500`);
  let body = await response.json();
  const equivalent = body.items.filter((supplier) => Date.parse(supplier.CreationDate) === milliseconds);
  assert.ok(equivalent.length >= 2);

  response = await twin.fetch(`${BASE}/suppliers?q=${encodeURIComponent(`CreationDate!='${plusFiveThirty}'`)}&limit=500`);
  body = await response.json();
  assert.ok(body.items.every((supplier) => Date.parse(supplier.CreationDate) !== milliseconds));

  response = await twin.fetch(`${BASE}/suppliers?q=${encodeURIComponent(`CreationDate<='${plusFiveThirty}'`)}&limit=500&orderBy=CreationDate:asc`);
  body = await response.json();
  assert.ok(body.items.every((supplier) => Date.parse(supplier.CreationDate) <= milliseconds));
  const equalIds = body.items
    .filter((supplier) => Date.parse(supplier.CreationDate) === milliseconds)
    .map((supplier) => supplier.SupplierId);
  assert.deepEqual(equalIds, [...equalIds].sort());
});

test("strict query parser rejects duplicates, unknowns, malformed expressions, and nested expand", async () => {
  const twin = await newTwin();
  const cases = [
    `${BASE}/suppliers?limit=1&limit=2`,
    `${BASE}/suppliers?unknown=true`,
    `${BASE}/suppliers?limit=01`,
    `${BASE}/suppliers?limit=0`,
    `${BASE}/suppliers?onlyData=yes`,
    `${BASE}/suppliers?fields=Supplier,Bogus`,
    `${BASE}/suppliers?orderBy=Supplier%20asc`,
    `${BASE}/suppliers?q=Status='Active'%20and%20CountryCode='US'`,
    `${BASE}/suppliers?q=Status=Active`,
    `${BASE}/suppliers?q=SupplierId%3E'8c9e3b8e-c531-578d-adb4-a84eae0bf165'`,
    `${BASE}/requisitions?expand=lines/schedules`,
    `${BASE}/requisitions?finder=ByDocumentNumber`,
  ];
  for (const path of cases) {
    const response = await twin.fetch(path);
    assert.equal(response.status, 400, path);
    const error = await response.json();
    assert.equal(error.status, "400");
    assert.match(error["o:errorCode"], /^FND-REST-/);
  }
});

test("runtime rejects static .json paths and unknown records deterministically", async () => {
  const twin = await newTwin();
  let response = await twin.fetch(`${BASE}/suppliers.json`);
  assert.equal(response.status, 400);
  response = await twin.fetch(`${BASE}/suppliers/00000000-0000-5000-8000-000000000000`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).title, "Not Found");
  response = await twin.fetch(`${BASE}/suppliers/%2e%2e/requisitions`);
  assert.equal(response.status, 400);
  const supplier = twin.state().resources.suppliers[0];
  response = await twin.fetch(`${BASE}/suppliers/${supplier.SupplierId}?limit=1`);
  assert.equal(response.status, 400);
});

test("every adjacent PO, line, schedule, and distribution route ancestor is enforced", async () => {
  const twin = await newTwin();
  const state = twin.state().resources;
  const firstPo = state.purchaseOrders.find((po) => state.purchaseOrderLines.filter((line) => line.POHeaderId === po.POHeaderId).length > 1);
  const firstLines = state.purchaseOrderLines.filter((line) => line.POHeaderId === firstPo.POHeaderId);
  const otherPoLine = state.purchaseOrderLines.find((line) => line.POHeaderId !== firstPo.POHeaderId);
  const firstSchedule = state.purchaseOrderSchedules.find((item) => item.POLineId === firstLines[0].POLineId);
  const siblingSchedule = state.purchaseOrderSchedules.find((item) => item.POLineId === firstLines[1].POLineId);
  const siblingDistribution = state.purchaseOrderDistributions.find((item) => item.ScheduleId === siblingSchedule.ScheduleId);

  const mismatches = [
    `${BASE}/purchaseOrders/${firstPo.POHeaderId}/child/lines/${otherPoLine.POLineId}`,
    `${BASE}/purchaseOrders/${firstPo.POHeaderId}/child/lines/${otherPoLine.POLineId}/child/schedules`,
    `${BASE}/purchaseOrders/${firstPo.POHeaderId}/child/lines/${firstLines[0].POLineId}/child/schedules/${siblingSchedule.ScheduleId}`,
    `${BASE}/purchaseOrders/${firstPo.POHeaderId}/child/lines/${firstLines[0].POLineId}/child/schedules/${firstSchedule.ScheduleId}/child/distributions/${siblingDistribution.DistributionId}`,
  ];
  for (const path of mismatches) {
    const response = await twin.fetch(path);
    assert.equal(response.status, 404, path);
    assert.equal((await response.json())["o:errorCode"], "FND-REST-RESOURCE");
  }
  const malformed = await twin.fetch(`${BASE}/purchaseOrders/not-a-uuid/child/lines`);
  assert.equal(malformed.status, 400);
});

test("nested child GET and create preserve canonical self links and Location", async () => {
  const seed = await loadSeed();
  const twin = await newTwin();
  const { record } = await createDraft(twin, seed, "nested-links");
  const lineBody = createBody(seed).lines[0];
  const collectionPath = `${BASE}/requisitions/${record.RequisitionHeaderId}/child/lines`;
  const created = await twin.fetch(collectionPath, { method: "POST", body: lineBody });
  assert.equal(created.status, 201);
  const line = await created.clone().json();
  const nestedPath = `${collectionPath}/${line.RequisitionLineId}`;
  assert.equal(created.headers.get("location"), `https://erp.meridiangrove.example${nestedPath}`);
  assert.equal(line.links[0].href, `https://erp.meridiangrove.example${nestedPath}`);

  const nested = await twin.fetch(nestedPath);
  assert.equal((await nested.json()).links[0].href, `https://erp.meridiangrove.example${nestedPath}`);
  const topLevelPath = `${BASE}/requisitionLines/${line.RequisitionLineId}`;
  const topLevel = await twin.fetch(topLevelPath);
  assert.equal((await topLevel.json()).links[0].href, `https://erp.meridiangrove.example${topLevelPath}`);
});
