import copy
import hashlib
import importlib.util
import json
import shutil
import sys
import unittest
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("procurement_build", ROOT / "build.py")
assert SPEC and SPEC.loader
BUILD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = BUILD
SPEC.loader.exec_module(BUILD)


class BuildTests(unittest.TestCase):
    def test_committed_outputs_are_current_and_seed_copies_match(self):
        summary = BUILD.build(check=True)
        self.assertEqual(summary["resources"], 19)
        self.assertEqual(summary["records"], 463)
        self.assertEqual(summary["outputs"], 150)
        self.assertEqual(
            (ROOT / "data" / "seed.json").read_bytes(),
            (ROOT / "site" / "data" / "seed.json").read_bytes(),
        )
        self.assertEqual(
            (ROOT / "data" / "schema.json").read_bytes(),
            (ROOT / "site" / "data" / "schema.json").read_bytes(),
        )

    def test_generation_is_byte_deterministic(self):
        source = json.loads((ROOT / "data" / "source.json").read_text(encoding="utf-8"))
        BUILD.validate_source(source)
        records_a, counters_a = BUILD.build_records(copy.deepcopy(source))
        records_b, counters_b = BUILD.build_records(copy.deepcopy(source))
        BUILD.validate_records(records_a)
        self.assertEqual(BUILD.canonical_json(records_a), BUILD.canonical_json(records_b))
        self.assertEqual(counters_a, counters_b)
        outputs_a = BUILD.generate_outputs(source, records_a, counters_a)
        outputs_b = BUILD.generate_outputs(source, records_b, counters_b)
        self.assertEqual(outputs_a, outputs_b)

    def test_registry_hashes_sizes_counts_and_every_generated_output(self):
        registry = json.loads((ROOT / "registry.json").read_text(encoding="utf-8"))
        site_registry = json.loads((ROOT / "site" / "registry.json").read_text(encoding="utf-8"))
        self.assertEqual(registry, site_registry)
        self.assertEqual(registry["generatedOutputCount"], len(registry["outputs"]))
        self.assertEqual(registry["canonicalHost"], "https://erp.meridiangrove.example")
        listed = set()
        for entry in registry["outputs"]:
            path = ROOT / entry["path"]
            payload = path.read_bytes()
            listed.add(entry["path"])
            self.assertEqual(entry["bytes"], len(payload), entry["path"])
            self.assertEqual(entry["sha256"], hashlib.sha256(payload).hexdigest(), entry["path"])
            self.assertIsInstance(entry["count"], int)
            self.assertGreaterEqual(entry["count"], 0)
        current = BUILD.generated_paths_on_disk() - {"registry.json", "site/registry.json"}
        self.assertEqual(listed, current)

    def test_static_collections_and_nested_children_have_canonical_links(self):
        seed = json.loads((ROOT / "data" / "seed.json").read_text(encoding="utf-8"))
        base = ROOT / "site" / "fscmRestApi" / "resources" / BUILD.API_VERSION
        envelope = json.loads((base / "purchaseOrders.json").read_text(encoding="utf-8"))
        self.assertEqual(
            set(envelope),
            {"items", "count", "hasMore", "limit", "offset", "links"},
        )
        self.assertEqual(envelope["count"], 12)
        self.assertTrue(envelope["items"][0]["links"][0]["href"].startswith(BUILD.HOST))
        requisition = seed["resources"]["requisitions"][0]
        child = (
            base
            / "requisitions"
            / requisition["RequisitionHeaderId"]
            / "child"
            / "lines.json"
        )
        self.assertTrue(child.is_file())
        child_envelope = json.loads(child.read_text(encoding="utf-8"))
        self.assertGreaterEqual(child_envelope["count"], 2)
        nested_route = (
            f"{BUILD.HOST}{BUILD.API_PREFIX}/requisitions/"
            f"{requisition['RequisitionHeaderId']}/child/lines"
        )
        self.assertEqual(child_envelope["links"][0]["href"], nested_route)
        for item in child_envelope["items"]:
            self.assertEqual(
                item["links"][0]["href"],
                f"{nested_route}/{item['RequisitionLineId']}",
            )
        po_line = seed["resources"]["purchaseOrderLines"][0]
        schedule = next(
            item for item in seed["resources"]["purchaseOrderSchedules"]
            if item["POLineId"] == po_line["POLineId"]
        )
        schedule_route = (
            f"{BUILD.HOST}{BUILD.API_PREFIX}/purchaseOrders/"
            f"{po_line['POHeaderId']}/child/lines/{po_line['POLineId']}/"
            "child/schedules"
        )
        schedule_path = (
            base
            / "purchaseOrders"
            / po_line["POHeaderId"]
            / "child"
            / "lines"
            / po_line["POLineId"]
            / "child"
            / "schedules.json"
        )
        schedule_envelope = json.loads(schedule_path.read_text(encoding="utf-8"))
        self.assertEqual(
            schedule_envelope["items"][0]["links"][0]["href"],
            f"{schedule_route}/{schedule['ScheduleId']}",
        )

    def test_seed_wide_lifecycles_invoice_allocations_and_return_chronology(self):
        seed = json.loads((ROOT / "data" / "seed.json").read_text(encoding="utf-8"))
        records = seed["resources"]
        BUILD.validate_seed_lifecycles(records)

        receipt_lines = {
            line["ReceiptLineId"]: line for line in records["receiptLines"]
        }
        allocated = {}
        for invoice_line in records["supplierInvoiceLines"]:
            receipt_line = receipt_lines[invoice_line["ReceiptLineId"]]
            self.assertEqual(invoice_line["POLineId"], receipt_line["POLineId"])
            allocated[invoice_line["ReceiptLineId"]] = (
                allocated.get(invoice_line["ReceiptLineId"], BUILD.Decimal(0))
                + BUILD.Decimal(invoice_line["Quantity"])
            )
        for receipt_line_id, quantity in allocated.items():
            self.assertLessEqual(
                quantity, BUILD.Decimal(receipt_lines[receipt_line_id]["NetQuantity"])
            )

        returned_receipts = [
            receipt for receipt in records["receipts"]
            if receipt["Status"] == "Partially Returned"
        ]
        self.assertEqual(len(returned_receipts), 1)
        receipt = returned_receipts[0]
        history = sorted(
            [
                item for item in records["documentHistory"]
                if item["DocumentId"] == receipt["ReceiptHeaderId"]
            ],
            key=lambda item: item["Sequence"],
        )
        self.assertEqual(
            [(item["FromStatus"], item["ToStatus"]) for item in history],
            [(None, "Received"), ("Received", "Partially Returned")],
        )
        self.assertGreater(history[1]["ActionDate"], receipt["CreationDate"])
        self.assertTrue(history[1]["ActorId"])
        self.assertTrue(history[1]["Comment"])

        corrupted = copy.deepcopy(records)
        target = next(
            item for item in corrupted["documentHistory"]
            if item["Sequence"] > 1
        )
        target["FromStatus"] = "Corrupted"
        with self.assertRaises(BUILD.BuildError):
            BUILD.validate_seed_lifecycles(corrupted)

    def test_source_contract_rejects_real_domains_nonfinite_and_wrong_counts(self):
        source = json.loads((ROOT / "data" / "source.json").read_text(encoding="utf-8"))
        invalid_domain = copy.deepcopy(source)
        invalid_domain["suppliers"][0]["email"] = "contact@example.com"
        with self.assertRaises(BUILD.BuildError):
            BUILD.validate_source(invalid_domain)
        invalid_count = copy.deepcopy(source)
        invalid_count["suppliers"].pop()
        with self.assertRaises(BUILD.BuildError):
            BUILD.validate_source(invalid_count)
        with self.assertRaises(BUILD.BuildError):
            BUILD.assert_json({"bad": float("nan")})

    def test_stale_generated_file_detection_in_isolated_project_tree(self):
        original_root = BUILD.ROOT
        original_stage = BUILD.STAGE_PATH
        work = ROOT / ".test-work" / "stale"
        shutil.rmtree(work, ignore_errors=True)
        try:
            BUILD.ROOT = work
            BUILD.STAGE_PATH = work / ".build-stage"
            (work / "data").mkdir(parents=True)
            (work / "data" / "schema.json").write_bytes(b"expected\n")
            (work / "site" / "data").mkdir(parents=True)
            (work / "site" / "data" / "extra.json").write_bytes(b"stale\n")
            problems = BUILD.check_outputs({"data/schema.json": b"expected\n"})
            self.assertIn("unexpected generated file: site/data/extra.json", problems)
        finally:
            BUILD.ROOT = original_root
            BUILD.STAGE_PATH = original_stage
            shutil.rmtree(ROOT / ".test-work", ignore_errors=True)

    def test_atomic_install_rolls_back_an_interrupted_multi_file_replacement(self):
        original_root = BUILD.ROOT
        original_stage = BUILD.STAGE_PATH
        work = ROOT / ".test-work" / "rollback"
        shutil.rmtree(work, ignore_errors=True)
        real_replace = BUILD.os.replace
        try:
            BUILD.ROOT = work
            BUILD.STAGE_PATH = work / ".build-stage"
            (work / "data").mkdir(parents=True)
            existing = work / "data" / "schema.json"
            existing.write_bytes(b"old schema\n")
            calls = 0

            def interrupted(source, target):
                nonlocal calls
                calls += 1
                if calls == 2:
                    raise OSError("injected install interruption")
                return real_replace(source, target)

            with mock.patch.object(BUILD.os, "replace", side_effect=interrupted):
                with self.assertRaises(OSError):
                    BUILD.install_outputs(
                        {
                            "data/schema.json": b"new schema\n",
                            "data/seed.json": b"new seed\n",
                        }
                    )
            self.assertEqual(existing.read_bytes(), b"old schema\n")
            self.assertFalse((work / "data" / "seed.json").exists())
            self.assertFalse((work / ".build-stage").exists())
        finally:
            BUILD.ROOT = original_root
            BUILD.STAGE_PATH = original_stage
            shutil.rmtree(ROOT / ".test-work", ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
