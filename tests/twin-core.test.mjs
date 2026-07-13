import assert from "node:assert/strict";
import test from "node:test";
import {
  TwinNetworkError,
  TwinRetryExhaustedError,
  createTwin,
  parseJsonStrict,
  sha256,
  uuidv5,
} from "../site/twin-core.mjs";
import {
  BASE,
  action,
  createBody,
  createDraft,
  current,
  loadSeed,
  newTwin,
} from "./helpers.mjs";

test("canonical SHA-256 and UUIDv5 match published algorithms", async () => {
  const seed = await loadSeed();
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(uuidv5(seed.namespace, "static-oracle-fusion/suppliers/blue-cairn"), seed.resources.suppliers[0].SupplierId);
});

test("strict JSON parser rejects duplicate keys, unsafe values, and trailing content", () => {
  assert.throws(() => parseJsonStrict('{"a":1,"a":2}'), /duplicate object key/);
  assert.throws(() => parseJsonStrict('{"a":9007199254740993}'), /unsafe JSON number/);
  assert.throws(() => parseJsonStrict('{"a":1}x'), /trailing content/);
  assert.equal(Object.getPrototypeOf(parseJsonStrict('{"safe":true}')), null);
});

test("seed and request values reject prototypes, dates without offsets, and nonfinite numbers", async () => {
  const seed = await loadSeed();
  const inherited = Object.create({ seed });
  assert.throws(() => createTwin(inherited), /plain object|non-JSON object/);
  const twin = createTwin({ seed });
  const sparse = [];
  sparse.length = 1;
  let response = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body: { lines: sparse } });
  assert.equal(response.status, 400);
  const accessor = {};
  Object.defineProperty(accessor, "value", { enumerable: true, get: () => "unsafe" });
  response = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body: accessor });
  assert.equal(response.status, 400);
  response = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    body: { ...createBody(seed), extra: Number.NaN },
  });
  assert.equal(response.status, 400);
  const invalid = createBody(seed);
  invalid.lines[0].NeedByDate = "2026-05-01T09:00:00";
  response = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    headers: { "x-logical-request-id": "bad-date" },
    body: invalid,
  });
  assert.equal(response.status, 400);
  invalid.lines[0].NeedByDate = "2026-02-31T09:00:00.000Z";
  response = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    headers: { "x-logical-request-id": "bad-calendar-date" },
    body: invalid,
  });
  assert.equal(response.status, 400);
});

test("tagged rejected bodies replay nested special values and cycles without caller mutation", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const nonfinite = { extra: Number.NaN };
  const nested = { records: [{ amount: Number.POSITIVE_INFINITY }, { amount: Number.NEGATIVE_INFINITY }] };
  const circular = { label: "cycle" };
  circular.self = circular;
  const bigint = { nested: [{ amount: 9_007_199_254_740_993n }] };
  const date = { nested: { value: new Date("2026-04-06T09:00:00.000Z") } };
  const markers = { undefinedValue: undefined, functionValue() {}, symbolValue: Symbol("fixture") };
  const cases = [
    [nonfinite, /body\.extra contains a non-finite number/],
    [nested, /body\.records\[0\]\.amount contains a non-finite number/],
    [circular, /body\.self contains a recursive value/],
    [bigint, /body\.nested\[0\]\.amount contains unsupported bigint/],
    [date, /body\.nested\.value contains a non-JSON object/],
    [markers, /body\.undefinedValue contains unsupported undefined/],
  ];
  for (const [body, detailPattern] of cases) {
    const response = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body });
    assert.equal(response.status, 400);
    assert.match((await response.json()).detail, detailPattern);
  }
  assert.equal(Number.isNaN(nonfinite.extra), true);
  assert.equal(nested.records[0].amount, Number.POSITIVE_INFINITY);
  assert.equal(circular.self, circular);
  assert.equal(bigint.nested[0].amount, 9_007_199_254_740_993n);
  assert.equal(date.nested.value.toISOString(), "2026-04-06T09:00:00.000Z");
  assert.equal(typeof markers.functionValue, "function");
  assert.equal(typeof markers.symbolValue, "symbol");

  const run = twin.exportRun();
  assert.ok(run.operations.every((operation) => operation.body.kind === "tagged"));
  const replayed = createTwin({ seed });
  assert.deepEqual(await replayed.replay(parseJsonStrict(JSON.stringify(run))), run.final);
});

test("supplier CRUD uses ABA-safe ETags and referential delete guards", async () => {
  const twin = await newTwin();
  const created = await twin.fetch(`${BASE}/suppliers`, {
    method: "POST",
    headers: { "x-logical-request-id": "supplier-create" },
    body: {
      SupplierNumber: "SUP-19999",
      Supplier: "Fixture Delta Supply",
      CountryCode: "US",
      CurrencyCode: "USD",
      Email: "orders@fixturedelta.example",
      Phone: "+1-202-555-0199",
    },
  });
  assert.equal(created.status, 201);
  const supplier = await created.clone().json();
  const firstEtag = created.headers.get("etag");
  let response = await twin.fetch(`${BASE}/suppliers/${supplier.SupplierId}`, {
    method: "PATCH",
    headers: { "if-match": firstEtag, "x-logical-request-id": "supplier-patch-a" },
    body: { Supplier: "Fixture Delta Supply Updated" },
  });
  assert.equal(response.status, 200);
  const secondEtag = response.headers.get("etag");
  response = await twin.fetch(`${BASE}/suppliers/${supplier.SupplierId}`, {
    method: "PATCH",
    headers: { "if-match": secondEtag, "x-logical-request-id": "supplier-patch-b" },
    body: { Supplier: "Fixture Delta Supply" },
  });
  assert.equal(response.status, 200);
  assert.notEqual(response.headers.get("etag"), firstEtag, "ABA content restoration must not restore an old ETag");
  const stale = await twin.fetch(`${BASE}/suppliers/${supplier.SupplierId}`, {
    method: "PATCH",
    headers: { "if-match": firstEtag, "x-logical-request-id": "supplier-stale" },
    body: { Supplier: "Stale" },
  });
  assert.equal(stale.status, 412);
  const deleted = await twin.fetch(`${BASE}/suppliers/${supplier.SupplierId}`, {
    method: "DELETE",
    headers: { "if-match": response.headers.get("etag"), "x-logical-request-id": "supplier-delete" },
  });
  assert.equal(deleted.status, 204);
  const seeded = await current(twin, "suppliers", (await loadSeed()).resources.suppliers[0].SupplierId);
  const guarded = await twin.fetch(`${BASE}/suppliers/${seeded.record.SupplierId}`, {
    method: "DELETE",
    headers: { "if-match": seeded.etag, "x-logical-request-id": "supplier-delete-guard" },
  });
  assert.equal(guarded.status, 409);
});

test("compound requisition create is atomic and failed validation consumes no number or revision", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const before = twin.stateDigest();
  const invalid = createBody(seed);
  invalid.lines.push({ ...invalid.lines[0], SupplierSiteId: seed.resources.supplierSites.at(-1).SupplierSiteId });
  const failed = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    headers: { "x-logical-request-id": "compound-invalid" },
    body: invalid,
  });
  assert.equal(failed.status, 400);
  assert.equal(twin.stateDigest(), before);
  const created = await twin.fetch(`${BASE}/requisitions`, {
    method: "POST",
    headers: { "x-logical-request-id": "compound-valid" },
    body: createBody(seed, "3.000"),
  });
  assert.equal(created.status, 201);
  const record = await created.json();
  assert.equal(record.RequisitionNumber, "REQ-MG-2026-0019");
  assert.equal(record.TotalAmount, "55.50");
  const lines = await (await twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/child/lines?limit=10`)).json();
  assert.equal(lines.count, 1);
  assert.equal(lines.items[0].LineAmountMinor, 5550);
});

test("mutation type, null, malformed JSON, and decimal bounds always return shaped 400 errors", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const supplier = seed.resources.suppliers.find((item) => item.Status === "Active");
  const selected = await current(twin, "suppliers", supplier.SupplierId);
  const cases = [
    [
      `${BASE}/suppliers/${supplier.SupplierId}`,
      { method: "PATCH", headers: { "if-match": selected.etag }, body: { Email: null } },
    ],
    [
      `${BASE}/requisitions`,
      { method: "POST", body: { ...createBody(seed), lines: [{ ...createBody(seed).lines[0], UnitPrice: `${"9".repeat(400)}.00` }] } },
    ],
    [
      `${BASE}/requisitions`,
      { method: "POST", body: { ...createBody(seed), lines: [{ ...createBody(seed).lines[0], Quantity: 2 }] } },
    ],
    [
      `${BASE}/requisitions`,
      { method: "POST", body: '{"Description":' },
    ],
    [
      `${BASE}/requisitions`,
      { method: "POST", body: Object.assign(Object.create({ inherited: true }), { safe: true }) },
    ],
  ];
  for (const [path, init] of cases) {
    const response = await twin.fetch(path, init);
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.equal(error.status, "400");
    assert.equal(error["o:errorCode"], "FND-REST-VALIDATION");
  }
});

test("draft requisition PATCH preserves an unchanged null justification", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const body = createBody(seed);
  delete body.Justification;
  const created = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body });
  const requisition = await created.clone().json();
  assert.equal(requisition.Justification, null);
  const patched = await twin.fetch(`${BASE}/requisitions/${requisition.RequisitionHeaderId}`, {
    method: "PATCH",
    headers: { "if-match": created.headers.get("etag") },
    body: { Description: "Only this editable field changed" },
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).Justification, null);
});

test("export and replay preserve failed requests, logical ordinals, and the next implicit ID", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  await assert.rejects(twin.fetch({}), /request input/);
  let response = await twin.fetch(`${BASE}/suppliers/../requisitions`);
  assert.equal(response.status, 400);
  response = await twin.fetch(`${BASE}/suppliers`, { method: "PUT" });
  assert.equal(response.status, 405);
  response = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body: '{"Description":' });
  assert.equal(response.status, 400);
  const invalid = createBody(seed);
  invalid.lines[0].UnitPrice = `${"8".repeat(400)}.00`;
  response = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body: invalid });
  assert.equal(response.status, 400);
  response = await twin.fetch(`${BASE}/requisitions`, { method: "POST", body: createBody(seed) });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).RequisitionNumber, "REQ-MG-2026-0019");

  const run = twin.exportRun();
  assert.deepEqual(run.operations.filter((item) => item.type === "request").map((item) => item.logicalOrdinal), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(run.operations.filter((item) => item.type === "request").map((item) => item.outcome.status), [undefined, 400, 405, 400, 400, 201]);
  assert.equal(run.final.logicalOrdinal, 7);

  const replayed = createTwin({ seed });
  assert.deepEqual(await replayed.replay(run), run.final);
  const [originalNext, replayNext] = await Promise.all([
    twin.fetch(`${BASE}/suppliers?limit=1`),
    replayed.fetch(`${BASE}/suppliers?limit=1`),
  ]);
  assert.equal(originalNext.headers.get("x-request-id"), "logical-0-000007");
  assert.equal(replayNext.headers.get("x-request-id"), originalNext.headers.get("x-request-id"));
});

test("logical request IDs are idempotent, fingerprinted, and concurrently reserved", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const request = {
    method: "POST",
    headers: { "x-logical-request-id": "same-create" },
    body: createBody(seed),
  };
  const [first, second] = await Promise.all([
    twin.fetch(`${BASE}/requisitions`, request),
    twin.fetch(`${BASE}/requisitions`, request),
  ]);
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(twin.state().resources.requisitions.length, 19);
  const conflictBody = createBody(seed);
  conflictBody.Description = "Different fingerprint";
  const conflict = await twin.fetch(`${BASE}/requisitions`, {
    ...request,
    body: conflictBody,
  });
  assert.equal(conflict.status, 409);
  const run = twin.exportRun();
  assert.ok(run.operations.some((item) => item.type === "reservationJoin"));
  const replayed = createTwin({ seed });
  assert.deepEqual(await replayed.replay(run), run.final);
});

test("concurrent replay separates invocation, outcome, settlement, and commit order", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const body = createBody(seed);
  const shared = {
    method: "POST",
    headers: { "x-logical-request-id": "concurrent-shared-create" },
    body,
  };
  const different = { ...body, Description: "Conflicting concurrent fingerprint" };
  const responses = await Promise.all([
    twin.fetch(`${BASE}/requisitions`, shared),
    twin.fetch(`${BASE}/requisitions`, shared),
    twin.fetch(`${BASE}/requisitions`, { ...shared, body: different }),
    twin.fetch(`${BASE}/requisitions`, { method: "POST", body: { extra: Number.NaN } }),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [201, 201, 409, 400]);

  const run = twin.exportRun();
  assert.deepEqual(run.operations.map((operation) => operation.type), [
    "request",
    "reservationJoin",
    "reservationConflict",
    "request",
  ]);
  assert.deepEqual(run.operations.map((operation) => operation.logicalOrdinal), [1, 2, 3, 4]);
  assert.deepEqual(run.operations.map((operation) => operation.journalOrdinal), [1, 2, 3, 4]);
  assert.deepEqual(run.operations.map((operation) => operation.outcomeOrdinal), [3, 4, 1, 2]);
  assert.deepEqual(run.operations.map((operation) => operation.settlementOrdinal), [3, 4, 1, 2]);
  assert.deepEqual(run.operations.map((operation) => operation.commitOrdinal), [1, null, null, null]);
  assert.deepEqual(run.operations.map((operation) => operation.concurrencyGroup), [1, 1, 1, 1]);

  const replayed = createTwin({ seed });
  assert.deepEqual(await replayed.replay(run), run.final);
  assert.deepEqual(replayed.exportRun(), run);
  const replayedAgain = createTwin({ seed });
  assert.deepEqual(await replayedAgain.replay(replayed.exportRun()), run.final);
  assert.deepEqual(replayedAgain.exportRun(), run);
});

test("concurrent retry interleaving replays exact outcomes, clock, trace, and ordinals", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed, retry: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 10 } });
  twin.setFaultPlan([{ type: "network", times: 1, match: { logicalRequestId: "retry-first" } }]);
  const responses = await Promise.all([
    twin.fetch(`${BASE}/suppliers?limit=1`, { headers: { "x-logical-request-id": "retry-first" } }),
    twin.fetch(`${BASE}/requisitions?limit=1`, { headers: { "x-logical-request-id": "fast-second" } }),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  const run = twin.exportRun();
  const requests = run.operations.filter((operation) => operation.type === "request");
  assert.deepEqual(requests.map((operation) => operation.logicalOrdinal), [1, 2]);
  assert.deepEqual(requests.map((operation) => operation.outcomeOrdinal), [2, 1]);
  assert.deepEqual(requests.map((operation) => operation.settlementOrdinal), [2, 1]);
  assert.deepEqual(requests.map((operation) => operation.concurrencyGroup), [1, 1]);

  const replayed = createTwin({ seed });
  assert.deepEqual(await replayed.replay(run), run.final);
  assert.equal(replayed.traceDigest(), twin.traceDigest());
  assert.deepEqual(replayed.exportRun(), run);
});

test("virtual retries handle 429/503, network, timeout, malformed, delay, and exhaustion", async () => {
  const seed = await loadSeed();
  let twin = createTwin({ seed, retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100 } });
  twin.setFaultPlan([{ type: "503", times: 1 }, { type: "429", times: 1, retryAfterMs: 20 }]);
  let response = await twin.fetch(`${BASE}/suppliers?limit=1`);
  assert.equal(response.status, 200);
  assert.equal(twin.now(), "2026-04-06T09:00:00.030Z");

  twin = createTwin({ seed, retry: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 10 } });
  twin.setFaultPlan([{ type: "network" }, { type: "timeout", delayMs: 15 }]);
  await assert.rejects(twin.request(`${BASE}/suppliers?limit=1`), TwinRetryExhaustedError);
  assert.equal(twin.now(), "2026-04-06T09:00:00.020Z");

  twin = createTwin({ seed });
  twin.setFaultPlan([{ type: "malformed" }]);
  response = await twin.fetch(`${BASE}/suppliers?limit=1`);
  await assert.rejects(response.json(), SyntaxError);

  twin = createTwin({ seed });
  twin.setFaultPlan([{ type: "delay", delayMs: 1234 }]);
  response = await twin.fetch(`${BASE}/suppliers?limit=1`);
  assert.equal(response.status, 200);
  assert.equal(twin.now(), "2026-04-06T09:00:01.234Z");
});

test("post-commit response loss retries through idempotency and replay is lossless", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed, retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 } });
  const { record } = await createDraft(twin, seed, "post-commit");
  const selected = await current(twin, "requisitions", record.RequisitionHeaderId);
  twin.setFaultPlan([{ type: "post-commit-loss", times: 1, match: { method: "POST" } }]);
  const response = await twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/action/submit`, {
    method: "POST",
    headers: { "if-match": selected.etag, "x-logical-request-id": "submit-post-commit" },
    body: {},
  });

  assert.equal(response.status, 200);
  assert.equal((await response.json()).Status, "Pending Approval");
  const run = twin.exportRun();
  assert.equal(run.operations.at(-1).body.kind, "json");
  const replayed = createTwin({ seed });
  const result = await replayed.replay(run);
  assert.deepEqual(result, run.final);
  assert.equal(replayed.traceDigest(), twin.traceDigest());
});

test("replay preserves request-mode failures, malformed responses, and text body representation", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  twin.setFaultPlan([{ type: "network" }]);
  await assert.rejects(twin.request(`${BASE}/suppliers?limit=1`), TwinRetryExhaustedError);
  twin.setFaultPlan([{ type: "malformed" }]);
  const malformed = await twin.fetch(`${BASE}/suppliers?limit=1`);
  await assert.rejects(malformed.json(), SyntaxError);
  twin.clearFaults();
  const created = await twin.fetch(`${BASE}/suppliers`, {
    method: "POST",
    headers: { "x-logical-request-id": "text-body-create" },
    body: JSON.stringify({
      SupplierNumber: "SUP-18888",
      Supplier: "Replay Text Body Supply",
      CountryCode: "US",
      CurrencyCode: "USD",
      Email: "orders@replaytext.example",
      Phone: "+1-202-555-0188",
    }),
  });
  assert.equal(created.status, 201);
  const run = twin.exportRun();
  assert.equal(run.operations.at(-1).body.kind, "text");
  assert.equal(run.operations.find((item) => item.type === "request").requestMode, "request");
  const replayed = createTwin({ seed });
  assert.deepEqual(await replayed.replay(run), run.final);
});

test("network post-commit loss without retry preserves committed state for explicit retry", async () => {
  const seed = await loadSeed();
  const twin = createTwin({ seed });
  const { record } = await createDraft(twin, seed, "lost-no-retry");
  const selected = await current(twin, "requisitions", record.RequisitionHeaderId);
  twin.setFaultPlan([{ type: "post-commit-loss", match: { logicalRequestId: "lost-submit" } }]);
  const init = {
    method: "POST",
    headers: { "if-match": selected.etag, "x-logical-request-id": "lost-submit" },
    body: {},
  };
  await assert.rejects(twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/action/submit`, init), TwinNetworkError);
  const retry = await twin.fetch(`${BASE}/requisitions/${record.RequisitionHeaderId}/action/submit`, init);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).Status, "Pending Approval");
});

test("reset restores content but invalidates old ETags with a generation", async () => {
  const twin = await newTwin();
  const seedContent = twin.contentDigest();
  const first = twin.state().resources.suppliers[0];
  const selected = await current(twin, "suppliers", first.SupplierId);
  await twin.fetch(`${BASE}/suppliers/${first.SupplierId}`, {
    method: "PATCH",
    headers: { "if-match": selected.etag, "x-logical-request-id": "before-reset" },
    body: { Supplier: "Changed in memory" },
  });
  assert.notEqual(twin.contentDigest(), seedContent);
  twin.reset();
  assert.equal(twin.contentDigest(), seedContent);
  assert.equal(twin.generation, 1);
  const after = await current(twin, "suppliers", first.SupplierId);
  assert.notEqual(after.etag, selected.etag);
});
