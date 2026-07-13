# Security policy

## Supported version

Security fixes apply to the latest `main` revision. This static project has no credential, account,
tenant connection, package install, backend, telemetry, service worker, or secret requirement.

## Reporting

Report a suspected vulnerability privately through the repository owner's GitHub security reporting
channel when available. Do not include real customer data, credentials, production URLs, or vendor
tenant exports in a report.

## Threat model

The committed site is static. Runtime data is synthetic and held in memory. Important boundaries:

- CSP restricts scripts, styles, images, connections, forms, frames, objects, fonts, and workers to
  the local static application as applicable.
- UI rendering uses DOM construction and `textContent`; API values are never assigned to HTML markup.
- Runtime bodies reject custom prototypes, recursion, symbols, unsupported values, nonfinite numbers,
  unsafe integers, duplicate JSON keys, and unknown schema fields.
- URL routing rejects credentials, malformed/encoded separators, traversal, fragments, and paths
  outside the fixed API base.
- CSV exports prefix formula-like text whose first non-whitespace character is `=`, `+`, `-`, or
  `@` before RFC 4180 quoting. Finite JavaScript number values, including negative numbers, remain
  typed numeric cells; text values are always treated as untrusted.
- Canonical links always use the fictional `.example` host.
- ETags and logical request IDs are concurrency simulation, not security controls.

## Integration guidance

Inject `twin.fetch`; do not replace global `fetch`. Never proxy arbitrary user URLs into it. Treat
exported runs as untrusted JSON: `replay()` validates their structure, but applications should still
apply ordinary file-size controls. Do not add production credentials, real contacts, real supplier
data, external analytics, remote scripts, permissive inline CSP directives, or a service worker.

This lab does not implement authentication or authorization. The persona picker is explicitly a
simulation convenience and must never be treated as an access decision.
