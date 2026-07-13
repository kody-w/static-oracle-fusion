# Deterministic scenarios

All stories begin from the committed seed and fixed UTC epoch. Use the Workbench or injected runtime.

## Fixture anchors

1. **Approval backlog** — four requisitions are Pending Approval with assigned tasks; approved,
   rejected, withdrawn, and Draft examples show complete history.
2. **Split ordering** — approved requisition lines feed multiple POs without exceeding requested
   quantity.
3. **PO lifecycle** — Draft, Pending Approval, Open, Canceled, Closed for Receiving, and Closed orders
   are present.
4. **Partial receiving** — open POs have partial receipts and nonzero derived open quantity.
5. **Return** — one receipt is created as Received, then a later reasoned return by a named actor
   transitions it to Partially Returned; its PO net/open quantities include the return.
6. **Invoice exceptions** — Unvalidated and On Hold invoices drive the overview exception metric;
   Validated and Paid records remain read-only.

Document numbers are `REQ-MG-2026-####`, `PO-MG-2026-####`, and `RCV-MG-2026-####`.

## Runtime lifecycle

1. POST a compound Draft requisition with a logical request ID.
2. GET the record and capture its ETag.
3. POST `action/submit`.
4. Find the assigned task with
   `finder=ByDocument;DocumentId={RequisitionHeaderId}`.
5. Switch the explicitly labeled simulation persona to that `AssigneeId`; approve once or twice.
6. POST `action/createPurchaseOrder`.
7. Submit and approve the PO.
8. Read `child/lines?expand=schedules`; receive part of one line.
9. Verify PO `ReceivedQuantity` and `OpenQuantity`.
10. Return part of the receipt and verify net/open derivation.

## Atomic failure

Attempt to receive more than PO open quantity. The response is 409. State and content digests,
document counters, receipt count, and record revisions remain unchanged. Then submit a valid receipt;
it receives the next unconsumed receipt number.

## Stale write

1. GET one Draft requisition and retain ETag A.
2. PATCH its description with ETag A, receiving ETag B.
3. PATCH it back to the original description with ETag B, receiving ETag C.
4. Retry with ETag A. The runtime returns 412 even though content may again match the first read.

## Post-commit loss

Configure:

```js
twin.setFaultPlan([{
  type: "post-commit-loss",
  times: 1,
  match: { method: "POST", logicalRequestId: "submit-loss-001" }
}]);
```

With retries enabled, the first attempt commits and loses its response; retry obtains the idempotent
committed response. Without retries, the call throws `TwinNetworkError`; sending the exact same
logical request returns the already committed result without duplicate history or numbering.

## Export and replay

Mix GETs, writes, malformed/network/HTTP failures, virtual advances, and reset. `exportRun()` preserves
the seed, retry configuration, original JSON-vs-text body representation, logical request ordinals,
controls, normalization/method/path failures, and final digests. `replay()` reproduces operations and
rejects any final state/content/trace/clock/ordinal mismatch.
