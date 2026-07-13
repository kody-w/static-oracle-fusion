import json
import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class SecurityAndDocumentationTests(unittest.TestCase):
    def test_required_public_project_files_exist_and_are_nonempty(self):
        required = [
            "README.md",
            "API.md",
            "DATA_MODEL.md",
            "BUSINESS_RULES.md",
            "SCENARIOS.md",
            "LIMITATIONS.md",
            "SECURITY.md",
            "CONTRIBUTING.md",
            "CHANGELOG.md",
            "ASSET_PROVENANCE.md",
            "llms.txt",
            "manifest.json",
            "LICENSE",
            ".github/workflows/ci.yml",
            ".github/workflows/pages.yml",
        ]
        for relative in required:
            path = ROOT / relative
            self.assertTrue(path.is_file(), relative)
            self.assertGreater(path.stat().st_size, 20, relative)

    def test_readme_states_boundary_policy_limitations_and_non_affiliation(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        for phrase in [
            "Static Procurement Cloud Lab",
            "Oracle Fusion Cloud Procurement REST APIs",
            "independently authored",
            "unaffiliated",
            "Meridian Grove Manufacturing",
            "https://erp.meridiangrove.example",
            "Static versus runtime boundary",
            "createProcurementTwin",
            "simulator policy",
            "No live Fusion trial",
            "synthetic",
        ]:
            self.assertIn(phrase, readme)
        limitations = (ROOT / "LIMITATIONS.md").read_text(encoding="utf-8")
        for phrase in [
            "authentication",
            "real BPM",
            "sourcing",
            "RFQ",
            "contracts",
            "tax",
            "localization",
            "currency conversion",
            "three-way",
            "payment",
            "accounting",
            "attachments",
            "webhooks",
            "full Oracle REST",
        ]:
            self.assertIn(phrase, limitations)

    def test_site_has_no_external_runtime_assets_unsafe_dom_or_worker(self):
        site_sources = "\n".join(
            path.read_text(encoding="utf-8")
            for path in [
                ROOT / "site" / "index.html",
                ROOT / "site" / "styles.css",
                ROOT / "site" / "app.mjs",
                ROOT / "site" / "app-helpers.mjs",
                ROOT / "site" / "twin-core.mjs",
            ]
        )
        self.assertNotRegex(
            site_sources,
            r"\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new Function)\b",
        )
        self.assertNotIn("serviceWorker", site_sources)
        urls = re.findall(r"https?://[^\s\"')]+", site_sources)
        self.assertTrue(
            all(url.startswith("https://erp.meridiangrove.example") for url in urls),
            urls,
        )
        html = (ROOT / "site" / "index.html").read_text(encoding="utf-8")
        csp = re.search(
            r'http-equiv="Content-Security-Policy" content="([^"]+)"', html
        )
        self.assertIsNotNone(csp)
        self.assertIn("default-src 'self'", csp.group(1))
        self.assertNotIn("'unsafe-inline'", csp.group(1))
        self.assertNotIn("'unsafe-eval'", csp.group(1))

    def test_repository_is_independent_from_reference_products_and_packages(self):
        excluded = {".git", ".pytest_cache", "__pycache__"}
        text = []
        for path in ROOT.rglob("*"):
            if not path.is_file() or any(part in excluded for part in path.parts):
                continue
            if "tests" in path.relative_to(ROOT).parts:
                continue
            if path.suffix.lower() not in {
                ".md",
                ".txt",
                ".json",
                ".mjs",
                ".py",
                ".css",
                ".html",
                ".yml",
                ".webmanifest",
            }:
                continue
            text.append(path.read_text(encoding="utf-8"))
        joined = "\n".join(text).lower()
        for forbidden in [
            "-".join(("static", "dynamics", "365")),
            " ".join(("aster", "lane")),
            "".join(("data", "verse")),
            " ".join(("customer", "service", "hub")),
            "".join(("node", "_modules")),
        ]:
            self.assertNotIn(forbidden, joined)
        self.assertFalse((ROOT / "package.json").exists())
        manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["runtime"]["dependencies"], [])
        self.assertFalse(manifest["site"]["serviceWorker"])
        self.assertFalse(manifest["site"]["telemetry"])

    def test_workflows_are_least_privilege_and_pages_publishes_only_site(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(
            encoding="utf-8"
        )
        pages = (ROOT / ".github" / "workflows" / "pages.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("contents: read", ci)
        self.assertNotIn("contents: write", ci)
        self.assertIn("path: site", pages)
        self.assertIn("pages: write", pages)
        self.assertIn("id-token: write", pages)
        self.assertNotIn("pull_request_target", f"{ci}\n{pages}")


if __name__ == "__main__":
    unittest.main()
