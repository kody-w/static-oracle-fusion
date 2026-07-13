# Limitations

This is an independent deterministic compatibility lab, not Oracle software and not a full enterprise
procurement system.

## Explicitly not simulated

- authentication, identity federation, authorization, duties, data roles, or access control;
- real BPM, orchestration, workflow engine, escalation, delegation, vacation rules, or notifications;
- sourcing, RFQ/RFI/auction, negotiation, supplier portal, onboarding, qualification, or risk;
- procurement contracts, blanket agreements, releases, catalogs, punchout, or content zones;
- tax engines, withholding, freight allocation, landed cost, or jurisdiction/localization rules;
- currency conversion, exchange rates, revaluation, or multi-ledger behavior;
- sophisticated two-way/three-way/four-way match tolerances or invoice holds;
- invoice write workflows, payment execution, banking, accounting, subledger, or general ledger;
- inventory costing, put-away, inspection, routing, ASN, barcode, warehouse, or mobile receiving;
- attachments, document rendering, import/export jobs, scheduled processes, webhooks, or events;
- full flexfields, descriptive/global segments, value sets, translations, or extensibility;
- full Oracle REST grammar, metadata, batch API, OAuth, media types, headers, or error catalog;
- persistence across reload, multi-process concurrency, network server semantics, or database locking.

## Deliberate simplifications

- One fictional USD tenant and explicit UTC.
- One schedule and distribution per generated PO line.
- Approval has one step through USD 10,000 and a second manager step above it; this is labeled
  **simulator policy**, not a real approval configuration claim.
- Returning an automatically closed PO reopens it; manual receiving close remains closed.
- Generic supplier and draft requisition CRUD is a local testing subset.
- Invoices are financially coherent but read-only.
- `q` supports typed comparisons and uppercase `AND`/`OR` without parentheses or functions.
- `expand` is one declared level.
- Static hosting exposes committed `.json` GET snapshots only.

## Trial-dependent gaps

No live Oracle Fusion Cloud Procurement trial was available. Exact trial-dependent details remain
unverified, including field nullability beyond this subset, server defaults, link ordering, finder
catalog, error codes/text, ETag representation, action naming/body variants, HTTP header behavior,
pagination edge cases, approval task projection, and tenant-configured status transitions. The
project uses publicly recognizable interface concepts only and does not claim parity for those gaps.

Use the explicit schema and tests as the contract for this simulator. Do not infer behavior beyond
that contract or use it to validate production authorization, accounting, tax, payment, or compliance.
