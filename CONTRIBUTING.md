# Contributing

Contributions must preserve independence, determinism, synthetic data, the static/runtime boundary,
and zero runtime dependencies.

1. Do not add Oracle logos, fonts, screenshots, CSS, copied documentation, copied OpenAPI material, or
   proprietary tenant exports.
2. Use only `.example`, reserved phone data, UUIDv5, explicit UTC, and fictional names.
3. Label invented behavior **simulator policy** and document compatibility/trial gaps.
4. Keep Python build code standard-library-only and browser code vanilla ESM/CSS.
5. Do not add packages, a backend, telemetry, external assets, or a service worker.
6. Validate projected compound writes before commit; failed writes may not consume business ordinals.
7. Add positive, negative, stale-ETag, post-commit-loss, atomicity, and replay coverage for actions.

Run:

```sh
python3 build.py
python3 build.py --check
node --test tests/*.test.mjs
python3 -m unittest discover -s tests -p 'test_*.py'
node --check site/twin-core.mjs
node --check site/app-helpers.mjs
node --check site/app.mjs
git diff --check
```

Generated files are committed. Never hand-edit `data/seed.json`, `data/schema.json`, `site/data/`,
`site/tenant-schema.mjs`, `site/fscmRestApi/`, or either registry.
