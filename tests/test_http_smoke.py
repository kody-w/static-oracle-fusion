import functools
import http.server
import json
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"


class QuietSubpathHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/lab":
            self.send_response(308)
            self.send_header("Location", "/lab/")
            self.end_headers()
            return
        if self.path.startswith("/lab/"):
            self.path = self.path[len("/lab") :]
        super().do_GET()

    def log_message(self, _format, *_args):
        return


class HttpSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        handler = functools.partial(QuietSubpathHandler, directory=str(SITE))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def get(self, path):
        with urllib.request.urlopen(f"{self.origin}{path}", timeout=5) as response:
            return response.status, response.headers, response.read()

    def test_root_site_assets_and_static_api(self):
        for path, content_type in [
            ("/", "text/html"),
            ("/styles.css", "text/css"),
            ("/app.mjs", "text/javascript"),
            ("/twin-core.mjs", "text/javascript"),
            ("/registry.json", "application/json"),
            ("/data/seed.json", "application/json"),
            (
                "/fscmRestApi/resources/11.13.18.05/suppliers.json",
                "application/json",
            ),
        ]:
            status, headers, payload = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertIn(content_type, headers.get_content_type(), path)
            self.assertTrue(payload, path)

    def test_pages_subpath_keeps_relative_assets_and_api_reachable(self):
        status, _, html = self.get("/lab/")
        self.assertEqual(status, 200)
        markup = html.decode("utf-8")
        self.assertIn('href="./styles.css"', markup)
        self.assertIn('src="./app.mjs"', markup)
        self.assertEqual(self.get("/lab/styles.css")[0], 200)
        self.assertEqual(self.get("/lab/data/seed.json")[0], 200)
        self.assertEqual(
            self.get(
                "/lab/fscmRestApi/resources/11.13.18.05/purchaseOrders.json"
            )[0],
            200,
        )

    def test_registry_is_complete_over_http(self):
        status, _, payload = self.get("/registry.json")
        self.assertEqual(status, 200)
        registry = json.loads(payload)
        self.assertEqual(
            registry["generatedOutputCount"], len(registry["outputs"])
        )
        self.assertEqual(len(registry["resources"]), 19)

    def test_nested_static_snapshot_and_static_runtime_boundary(self):
        seed = json.loads((SITE / "data" / "seed.json").read_text(encoding="utf-8"))
        requisition_id = seed["resources"]["requisitions"][0][
            "RequisitionHeaderId"
        ]
        nested = (
            "/fscmRestApi/resources/11.13.18.05/requisitions/"
            f"{requisition_id}/child/lines.json"
        )
        status, _, payload = self.get(nested)
        self.assertEqual(status, 200)
        self.assertGreater(json.loads(payload)["count"], 0)
        status, headers, payload = self.get(
            "/fscmRestApi/resources/11.13.18.05/suppliers"
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "text/html")
        self.assertNotIn(b'"items"', payload)


if __name__ == "__main__":
    unittest.main()
