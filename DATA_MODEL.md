# Data model

The canonical schema is generated at `data/schema.json` and copied byte-for-byte to
`site/data/schema.json`. The source catalog is `data/source.json`; `build.py` derives all operational
records. Every stored identifier is UUIDv5 under the committed namespace.

## Foundation

- **businessUnits** own requisitions, supplier sites, distributions, agents, and invoices.
- **procurementAgents** are synthetic requesters, buyers, receiving staff, and approval personas.
- **inventoryOrganizations** own **deliverToLocations**.
- **suppliers** own **supplierSites**. A site declares its procurement BU, currency, purchasing/pay
  flags, status, and fictional address.

## Document lineage

```text
requisition
  └─ requisition line
       └─ purchase order line
            └─ schedule
                 ├─ distribution
                 ├─ receipt request
                 └─ receipt line
                      └─ supplier invoice line

purchase order ── receipt
purchase order ── supplier invoice
document ── approval task
document ── document history
```

One requisition line can be split across multiple purchase orders, but ordered quantity cannot exceed
requested quantity. This profile creates one schedule and one distribution per PO line; the separate
resources retain the hierarchy needed for lineage and future local tests.

## Exact numeric representation

Money and unit prices are canonical decimal strings with scale 2 plus integer minor-unit fields on
totals and lines. Quantities are canonical decimal strings with scale 3. Runtime multiplication uses
integer arithmetic and half-up conversion from quantity thousandths × price cents. JSON binary
floating-point is never the source of a committed financial total.

Derived PO quantities:

```text
NetReceivedQuantity = ReceivedQuantity - ReturnedQuantity
OpenQuantity        = OrderedQuantity - NetReceivedQuantity
```

Header quantities are sums of lines. Receipt requests mirror schedule open quantity. Cumulative
invoice quantity is allocated across concrete receipt lines and cannot exceed either a referenced
receipt line's net quantity or net received PO quantity. All documents in this release use USD and
preserve the source UOM.

## Counts

| Resource | Count |
| --- | ---: |
| suppliers / supplier sites | 12 / 20 |
| procurement agents / business units | 5 / 3 |
| inventory organizations / locations | 4 / 10 |
| requisitions / lines | 18 / 45 |
| purchase orders / lines / schedules / distributions | 12 / 32 / 32 / 32 |
| receipt requests | 32 |
| receipts / lines | 10 / 25 |
| supplier invoices / lines | 8 / 23 |
| approval tasks / document history | 27 / 113 |

## Temporal model

All timestamps are explicit UTC with millisecond precision. Receipt and return events are separate,
ordered actions; document, line, schedule, and receipt-request update timestamps never precede their
lineage events. Seed time is fixed at
`2026-04-06T09:00:00.000Z`. Runtime commits advance virtual UTC by one second; retry, delay, timeout,
and explicit advance operations move only the virtual clock. No wall clock or randomness influences
records, IDs, ETags, numbers, traces, or digests.

## Generated representation

The seed omits response-only `links` and runtime revisions. Static and runtime responses add canonical
links. Runtime revisions begin at one and are monotonic per record within a reset generation.
`registry.json` records every non-registry generated file's SHA-256, byte size, and logical count.
