# Business rules

Rules labeled **simulator policy** are intentionally simple local behavior, not a statement about a
real Fusion tenant's configuration.

## Transaction boundary

Every write is evaluated against a cloned projected state. Schema, lookups, status, totals, quantities,
and complete cross-document lineage must validate before one commit replaces current state. On
failure, no business identifier, document number, counter, revision, or mutation timestamp is
consumed. Fault attempt counters and explicit virtual retry time are outside the business transaction.

## Requisitions

- Compound create requires one or more positive lines and creates a Draft header, lines, and history.
- Only Draft headers and lines are directly editable or deletable.
- Submit requires valid positive lines and assigns the first approval step.
- Only Pending Approval can be withdrawn, approved, or rejected.
- `ActorId` must equal the currently assigned synthetic task assignee.
- One approval is required through USD 10,000; above USD 10,000 a Procurement Manager is assigned a
  second step (**simulator policy**).
- PO conversion requires Approved or Partially Ordered status and positive open line quantity.
- A requisition line may be split, but cumulative PO quantity cannot exceed requested quantity.
- Conversion may select one or more explicit lines and quantities. Unselected lines keep Approved
  status and their full open quantity; selected lines derive Partially Ordered or Ordered from their
  own cumulative balance, while the header derives Partially Ordered or Ordered across all lines.

## Purchase orders

- Conversion groups only one active supplier, active site, BU, currency, and UOM-consistent line set.
- Conversion atomically creates header, lines, one schedule/line, one distribution/line, receipt
  requests, lineage, and history.
- A Draft PO can be submitted. The assigned synthetic manager can approve Pending Approval to Open.
- Cancel is blocked after any receipt or invoice lineage exists.
- `FINAL` close requires zero open quantity. `RECEIVING` permits an explicit manual receiving close
  and retains open quantity (**simulator policy**).
- Canceled and Closed for Receiving documents have no direct PO reopen action. An automatically
  Closed PO can transition back to Open only through an eligible receipt return.

## Receiving and returns

- Receive requires an Open PO, active matching inventory organization, selected PO lines, positive
  scale-3 quantity, and matching UOM when supplied.
- Each selected schedule must belong to the selected inventory organization.
- Quantity cannot exceed current open quantity.
- A full receipt derives zero open quantity and closes the PO.
- Return requires a receipt line and cannot exceed that line's unreturned, uninvoiced received
  quantity.
- Returning from an automatically Closed PO reopens it so the new open quantity is visible
  (**simulator policy**). A manual Closed for Receiving PO, its schedules, and its receipt requests
  remain closed; this profile has no explicit reopen action.
- Receipt, PO line, schedule, receipt request, header totals, and history change together.

## Invoices

Seeded invoices preserve PO, supplier, site, BU, currency, receipt, and line lineage. Header amount is
the exact sum of lines; cumulative invoice quantity is allocated across receipt lines and never
exceeds either its referenced receipt-line net quantity or PO-line net received quantity. Invoices are read-only:
validation, hold release, payment, cancellation, accounting, and tolerance behavior are deliberately
not action-simulated.

## Concurrency and retry

- Existing-record writes/actions require `If-Match`.
- ETags include reset generation, monotonic revision, and content digest; an A→B→A update cannot
  restore the old ETag.
- Logical request IDs reserve concurrent mutations and cache committed responses by canonical
  fingerprint.
- Run journals retain invocation order separately from deterministic outcome, settlement, and commit
  ordinals, including concurrent reservation joins, conflicts, and normalization failures.
- Post-commit response loss occurs after state and idempotency cache commit.
- Retry uses virtual exponential backoff and never sleeps.
- Failed validation never commits a partial compound transaction.
