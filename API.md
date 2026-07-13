# API compatibility profile

This project independently simulates a strict local subset targeting Oracle Fusion Cloud Procurement
REST API shapes. It is not copied documentation, an OpenAPI definition, or a completeness claim.

## Addressing

- Canonical fictional host: `https://erp.meridiangrove.example`
- Base path: `/fscmRestApi/resources/11.13.18.05/`
- Static files: append `.json` to a collection or generated child snapshot.
- Runtime: use extensionless collection, record, child, and action paths.

Static Pages is GET-only. All writes, live queries, record routing, actions, ETags, faults, and retry
behavior require `createProcurementTwin()` or `createTwin()`.

## Resources

| Resource | Key | Seed count | Runtime write profile |
| --- | --- | ---: | --- |
| `suppliers` | `SupplierId` | 12 | create, patch, guarded delete |
| `supplierSites` | `SupplierSiteId` | 20 | create, patch, guarded delete |
| `procurementAgents` | `ProcurementAgentId` | 5 | read-only |
| `businessUnits` | `BusinessUnitId` | 3 | read-only |
| `inventoryOrganizations` | `InventoryOrganizationId` | 4 | read-only |
| `deliverToLocations` | `DeliverToLocationId` | 10 | read-only |
| `requisitions` | `RequisitionHeaderId` | 18 | compound create, draft patch/delete, actions |
| `requisitionLines` | `RequisitionLineId` | 45 | draft child create/patch/delete |
| `purchaseOrders` | `POHeaderId` | 12 | actions only |
| `purchaseOrderLines` | `POLineId` | 32 | workflow-derived |
| `purchaseOrderSchedules` | `ScheduleId` | 32 | workflow-derived |
| `purchaseOrderDistributions` | `DistributionId` | 32 | workflow-derived |
| `receivingReceiptRequests` | `ReceiptRequestId` | 32 | workflow-derived |
| `receipts` | `ReceiptHeaderId` | 10 | receive/return actions |
| `receiptLines` | `ReceiptLineId` | 25 | workflow-derived |
| `supplierInvoices` | `InvoiceId` | 8 | read-only |
| `supplierInvoiceLines` | `InvoiceLineId` | 23 | read-only |
| `approvalTasks` | `ApprovalTaskId` | 27 | action-derived |
| `documentHistory` | `HistoryId` | 113 | append-only action-derived |

## Reads

Collection:

```text
GET /fscmRestApi/resources/11.13.18.05/requisitions
```

Record:

```text
GET /fscmRestApi/resources/11.13.18.05/requisitions/{RequisitionHeaderId}
```

Nested children:

```text
GET .../requisitions/{id}/child/lines
GET .../purchaseOrders/{id}/child/lines
GET .../purchaseOrders/{id}/child/lines/{lineId}/child/schedules
GET .../purchaseOrders/{id}/child/lines/{lineId}/child/schedules/{scheduleId}/child/distributions
GET .../receipts/{id}/child/lines
GET .../supplierInvoices/{id}/child/lines
GET .../suppliers/{id}/child/sites
```

Collections return:

```json
{
  "items": [],
  "count": 0,
  "hasMore": false,
  "limit": 25,
  "offset": 0,
  "links": []
}
```

`count` is the current page count. Ordering always adds the resource key as a final ascending
tie-break. Links always use the fictional canonical host, regardless of the test runner origin.

## Query grammar

Exactly one value per parameter is permitted.

| Parameter | Supported grammar |
| --- | --- |
| `fields` | comma-separated declared fields |
| `expand` | comma-separated declared one-level relations; no slash/nesting |
| `onlyData` | lowercase `true` or `false` |
| `limit` | canonical integer 1–500; default 25 |
| `offset` | canonical nonnegative safe integer |
| `orderBy` | `Field:asc` or `Field:desc`, comma-separated |
| `q` | typed comparisons joined by uppercase `AND`/`OR`; `AND` binds first |
| `finder` | one declared name and its exact semicolon/comma parameter set |

Strings, IDs, and datetimes in `q` use single quotes; embedded apostrophes are doubled. Decimal,
integer, and boolean literals are unquoted. Decimal scale must match the schema. Parentheses,
functions, nested paths, implicit conversions, lowercase boolean operators, and arbitrary finder
names are rejected. Datetime equality and ordering compare the represented instant, so values with
different explicit offsets that resolve to the same UTC millisecond are equal.

Examples:

```text
?fields=OrderNumber,Status,OpenQuantity&onlyData=true
?expand=lines&limit=5&offset=0
?orderBy=Status:asc,OrderNumber:desc
?q=Status='Open' AND OpenQuantity>0.000
?finder=ByDocumentNumber;OrderNumber=PO-MG-2026-0003
?finder=PendingForAssignee;AssigneeId={uuid}
```

Declared no-argument finders include `ActiveSuppliers`, `ActiveAgents`, `PendingApproval`,
`ApprovedWithOpenQuantity`, `OpenOrders`, `ReceiptsDue`, `OpenReceiptRequests`, `RecentReceipts`, and
`UnmatchedInvoices`. Parameterized finders are visible in `data/schema.json`.

## ETags and mutation headers

Record GETs return weak, ABA-safe ETags:

```text
W/"g0-r1-0123456789abcdef"
```

Existing-record PATCH, DELETE, and every action require exact `If-Match`; `*` is accepted as an
explicit simulator override. Missing preconditions return 428 and stale preconditions return 412.
Reset increments `g`, so pre-reset ETags remain stale even when record content returns to the seed.

Set `x-logical-request-id` on writes. A committed request is cached by canonical method, path, headers,
and body representation. Same ID/same fingerprint returns the committed response; same ID/different
fingerprint returns 409. Concurrent same-ID calls share one reservation.

## Generic writes

Create a compound draft requisition:

```js
const response = await twin.fetch(
  "/fscmRestApi/resources/11.13.18.05/requisitions",
  {
    method: "POST",
    headers: { "x-logical-request-id": "req-create-001" },
    body: {
      Description: "Synthetic bearing replenishment",
      BusinessUnitId: "{uuid}",
      RequesterId: "{uuid}",
      CurrencyCode: "USD",
      lines: [{
        ItemNumber: "BRG-6205",
        ItemDescription: "Sealed radial bearing 6205",
        CategoryCode: "BEARINGS",
        Quantity: "5.000",
        UOMCode: "EA",
        UnitPrice: "18.50",
        SupplierId: "{uuid}",
        SupplierSiteId: "{uuid}",
        DeliverToLocationId: "{uuid}",
        NeedByDate: "2026-05-01T09:00:00.000Z"
      }]
    }
  }
);
```

Bodies must contain plain JSON values only. Unknown fields, duplicate JSON object keys, custom
prototypes, symbols, recursion, nonfinite numbers, unsafe integers, dates without offsets, wrong
decimal scale, decimal values with more than 12 whole-number digits, and undeclared status values
return a shaped 400 before commit. Run export uses a JSON-safe tagged graph for a rejected in-memory
body, preserving its nested path, special value, descriptors, and circular references sufficiently
to reproduce the exact normalization outcome without modifying the caller's value.

## Actions

Actions are POSTs to `{resource}/{id}/action/{name}` with `If-Match`.

| Binding | Action | Body |
| --- | --- | --- |
| requisition | `submit` | `{}` |
| requisition | `withdraw` | `{ "Comment"?: string }` |
| requisition | `approve` | `{ "ActorId": uuid, "Comment"?: string }` |
| requisition | `reject` | `{ "ActorId": uuid, "Comment": string }` |
| requisition | `createPurchaseOrder` | `{ "lines"?: [{ "RequisitionLineId", "Quantity"? }], "ProcurementAgentId"?: uuid }` |
| purchase order | `submit` | `{}` |
| purchase order | `approve` | `{ "ActorId": uuid, "Comment"?: string }` |
| purchase order | `cancel` | `{ "Reason": string }` |
| purchase order | `close` | `{ "Reason": string, "Mode"?: "FINAL" \| "RECEIVING" }` |
| purchase order | `receive` | `{ "InventoryOrganizationId": uuid, "PackingSlip"?: string, "lines": [{ "POLineId", "Quantity", "UOMCode"? }] }` |
| receipt | `return` | `{ "Reason": string, "lines": [{ "ReceiptLineId", "Quantity", "UOMCode"? }] }` |

`createPurchaseOrder.lines` is an explicit selectable subset. Each positive scale-3 `Quantity` may
consume all or part of that line's current open quantity. One call may include multiple lines only
when they share one active supplier and purchasing site and that site's business unit and currency
match the requisition. Unselected lines remain approved with their open quantities unchanged. When
`lines` is omitted, the runtime selects every open line and applies the same one-PO grouping policy.

All action bodies use exact field sets. Actions project all changes first, validate the full
transaction, then commit once. A post-commit response-loss fault commits and caches before throwing,
so the same logical request can recover without duplication.

Version 2 run exports journal invocation order independently from outcome, settlement, and commit
ordinals. They include response and error digests for normalization, unsupported-method,
malformed-body, reservation join/conflict, and route failures, plus concurrency groups and each
logical request ordinal. Replay re-invokes each recorded concurrent group, verifies the complete
journal and final digests, and preserves the next implicit logical request ID. Replaying an exported
replay produces the same export.

## Errors

Errors are deterministic:

```json
{
  "title": "Bad Request",
  "status": "400",
  "detail": "limit must be from 1 through 500.",
  "o:errorCode": "FND-REST-QUERY"
}
```

Expected statuses include 400, 404, 405, 409, 412, 428, 429, and 503. Error wording is simulator
text, not copied vendor text.

## Fault plans

`setFaultPlan()` accepts ordered entries with `type`, optional `times`, `delayMs`, `retryAfterMs`,
and exact-match `{ method, path, logicalRequestId }`. Types are `network`, `timeout`, `malformed`,
`429`, `503`, `delay`, and `post-commit-loss`. Time and backoff advance the virtual clock without
sleeping.
