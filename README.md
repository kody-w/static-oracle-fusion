# Static Procurement Cloud Lab

**Independent, deterministic, zero-dependency procurement REST compatibility simulator.**

Static Procurement Cloud Lab is a standalone environment for demos, tests, training, and integration
prototyping. Its factual compatibility target is a deliberately limited subset of **Oracle Fusion Cloud Procurement REST APIs**,
version path `11.13.18.05`. It is independently authored, unaffiliated, and not an Oracle product. It
contains no Oracle logo, font, screenshot, stylesheet, copied documentation, or copied OpenAPI
description.

The tenant is entirely fictional: **Meridian Grove Manufacturing** at
`https://erp.meridiangrove.example`. All records are synthetic, all contact domains use `.example`,
phone numbers use the reserved `+1-202-555-01xx` range, and virtual time starts at
`2026-04-06T09:00:00.000Z`.

Compatibility profile: **public-docs-subset**. No live Fusion trial was available for this release.
The project therefore does not claim complete, certified, official, or drop-in parity. Any behavior
not established by the target's public interface shape is labeled **simulator policy**.

## Quickstart

Requirements: Python 3.9+ and Node.js 20+. There is no package install, backend, service worker,
telemetry, or external runtime dependency.

```sh
python3 build.py --check
node --test tests/*.test.mjs
python3 -m unittest discover -s tests -p 'test_*.py'
python3 -m http.server --directory site 8000
```

Open <http://localhost:8000/>. Direct `file:` loading is unsupported because browsers restrict ESM
and fixture requests. The Pages workflow publishes exactly `site/`.

Regenerate committed data:

```sh
python3 build.py
python3 build.py --check
git diff --check
```

The standard-library build stages every output inside the repository, validates the full projected
dataset before installation, rolls back an interrupted install, removes stale generated files, and
uses canonical JSON, UUIDv5, a fixed UTC epoch, sorted records, exact decimal strings, and SHA-256.

## Static fixture example

GitHub Pages can serve only committed files. Static collections use `.json`:

```js
const response = await fetch(
  "./fscmRestApi/resources/11.13.18.05/suppliers.json",
);
const suppliers = await response.json();
console.log(suppliers.count, suppliers.items[0].Supplier);
```

```sh
curl 'http://localhost:8000/fscmRestApi/resources/11.13.18.05/requisitions.json'
```

Snapshots and nested child snapshots contain `items`, `count`, `hasMore`, `limit`, `offset`, and
canonical links at the fictional host.

## Injected runtime examples

Use the fetch-like runtime as an injected dependency. Do not replace global `fetch`.

### Browser

```js
import { createProcurementTwin } from "./twin-core.mjs";

const seed = await fetch("./data/seed.json").then((response) => response.json());
const twin = createProcurementTwin({
  seed,
  retry: { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 5_000 },
});

const response = await twin.fetch(
  "/fscmRestApi/resources/11.13.18.05/purchaseOrders"
    + "?finder=OpenOrders&limit=2&orderBy=OrderNumber:asc",
);
console.log(response.status, (await response.json()).items);
```

### Node.js

Run this from the repository root:

```js
import { readFile } from "node:fs/promises";
import { createTwin } from "./site/twin-core.mjs";

const seed = JSON.parse(await readFile("./data/seed.json", "utf8"));
const twin = createTwin({ seed });
const response = await twin.fetch(
  "/fscmRestApi/resources/11.13.18.05/requisitions"
    + "?q=Status='Pending Approval'&limit=3",
);

console.log(response.status, (await response.json()).count);
```

`createProcurementTwin()` and its alias `createTwin()` return a `ProcurementTwin`:

- `fetch(input, init)` — fetch-like responses and configured virtual retries.
- `request(input, init)` — throws `TwinRetryExhaustedError` after retryable exhaustion.
- `injectableFetch()` — bound injection function.
- `setFaultPlan(plan)` / `clearFaults()` — deterministic attempt faults.
- `advanceTime(milliseconds)` / `now()` — virtual UTC only; no wall-clock waits.
- `state()` / `stateDigest()` / `contentDigest()` / `traceDigest()` — canonical inspection.
- `reset()` — restores seed content while incrementing the ETag generation.
- `exportRun()` / `replay(run)` — lossless calls, normalization failures, logical request ordinals,
  concurrent invocation/outcome ordering, tagged rejected bodies, controls, configuration, and
  digest verification.

## Static versus runtime boundary

| Capability | Committed Pages JSON | Injected browser/Node runtime |
| --- | --- | --- |
| Collection snapshots | Yes, `.json` | Yes, extensionless |
| Record and nested-child GET | Snapshot children only | Yes |
| `fields`, `expand`, `onlyData`, paging, ordering, `q`, finder | No | Yes |
| POST, PATCH, DELETE | No | Supported declared subset |
| Procurement lifecycle actions | No | Yes |
| ETags, stale-write protection, logical idempotency | No | Yes |
| 429/503/network/timeout/malformed/delay/post-commit loss | No | Yes |
| Virtual retry and UTC | No | Yes |
| Trace, reset, export, replay | No | Yes |

A URL such as `suppliers.json` is a static file. A query such as
`suppliers?q=Status='Active'`, a record URL, or an action is meaningful only to the injected runtime.
Browser writes are memory-only and disappear on reset or page reload.

## Compatibility surface

Base: `/fscmRestApi/resources/11.13.18.05/`

Resources include suppliers and sites, procurement agents, business units, inventory organizations,
deliver-to locations, requisitions and lines, purchase orders and lines/schedules/distributions,
receipt requests, receipts and lines, read-only supplier invoices and lines, approval tasks, and
document history. See [API.md](API.md).

Strict queries support:

- `fields=FieldA,FieldB`
- `expand=lines` for declared one-level relationships
- `onlyData=true|false`
- `limit=1..500` and canonical nonnegative `offset`
- `orderBy=Field:asc,OtherField:desc`, with stable primary-ID tie-breaking
- typed `q` comparisons (`=`, `!=`, `<`, `<=`, `>`, `>=`) joined by uppercase `AND`/`OR`
- declared local finders such as `finder=ByDocumentNumber;RequisitionNumber=REQ-MG-2026-0001`

Unknown, duplicate, malformed, nested, or unsupported query syntax returns deterministic HTTP 400;
it is never silently ignored.

## Workflows

Runtime actions cover:

1. submit or withdraw a requisition;
2. approve or reject the currently assigned requisition step;
3. create a PO atomically from approved open requisition quantities;
4. submit, approve, cancel, or close a PO;
5. partially or fully receive selected PO lines;
6. partially or fully return receipt lines.

The simulator enforces requisition → PO → schedule → receipt → invoice lineage; selective and
split requisition-line conversion; supplier/site/BU consistency; currency and UOM snapshots; exact
totals; no overordering, overreceipt, or overreturn;
terminal-document guards; projected-state validation; idempotency; and stale ETags. Failed
transactions consume no document number, identifier, or revision. Invoices are intentionally
read-only because payment and accounting are outside this profile.

The labeled requisition approval simulator policy requires one assigned approver at or below USD
10,000 and a second Procurement Manager step above USD 10,000; purchase orders use one manager step.
Persona switching in the workbench is simulation, not authentication or authorization.

## Deterministic fixture

The seed has **463 records across 19 resources**:

- 12 suppliers, 20 sites, 5 agents, 3 business units;
- 4 inventory organizations and 10 locations;
- 18 requisitions and 45 lines;
- 12 purchase orders and 32 lines, schedules, distributions, and receipt requests;
- 10 receipts and 25 receipt lines;
- 8 supplier invoices and 23 receipt-allocated invoice lines;
- 27 approval tasks and 113 document-history events.

Statuses cover draft, pending, approved, rejected, withdrawn, open, canceled, closed, partial receipt,
return, invoice exception, validation, and paid read-only stories. See [SCENARIOS.md](SCENARIOS.md).

## Workbench

The original Procurement Operations Workbench includes Overview, Suppliers, Requisitions, Purchase
Orders, Receiving, Invoices, Approvals, and Simulation / API. It provides local search and sorting,
selection, 50-row paging, responsive grids, header/line/history/related forms, lifecycle dialogs,
explicit simulation personas, dirty-form guards, stale-ETag recovery, fault controls, trace digests,
run export/replay, formula-neutralized RFC 4180 CSV export, keyboard navigation, safe DOM
construction, and a restrictive CSP. There are no dead navigation or toolbar controls.

## Documentation

- [API.md](API.md) — routes, queries, errors, writes, actions, and examples
- [DATA_MODEL.md](DATA_MODEL.md) — resources, keys, counts, and lineage
- [BUSINESS_RULES.md](BUSINESS_RULES.md) — transactional and approval policy
- [SCENARIOS.md](SCENARIOS.md) — fixture stories and reproducible flows
- [LIMITATIONS.md](LIMITATIONS.md) — exact non-goals and trial-dependent gaps
- [SECURITY.md](SECURITY.md) — threat model and safe integration
- [ASSET_PROVENANCE.md](ASSET_PROVENANCE.md) — independent asset provenance

## Trademark and non-affiliation

Oracle and Oracle Fusion are trademarks of Oracle Corporation and/or its affiliates. Their names are
used only to identify the compatibility target. This project is not affiliated with, endorsed by,
certified by, or sponsored by Oracle. “Static Procurement Cloud Lab,” Meridian Grove Manufacturing,
the interface, fixtures, text, CSS, and assets are independent synthetic work.

## License

[MIT](LICENSE)
