#!/usr/bin/env python3
"""Build the deterministic Static Procurement Cloud Lab fixtures."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import sys
import uuid
from collections import defaultdict
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parent
SOURCE_PATH = ROOT / "data" / "source.json"
STAGE_PATH = ROOT / ".build-stage"
API_VERSION = "11.13.18.05"
API_PREFIX = f"/fscmRestApi/resources/{API_VERSION}"
HOST = "https://erp.meridiangrove.example"
UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
UTC_PATTERN = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"
)
DECIMAL_PATTERN = re.compile(r"^(?:0|[1-9]\d*)\.\d+$")
PHONE_PATTERN = re.compile(r"^\+1-202-555-01\d{2}$")
MAX_SAFE_INTEGER = 9_007_199_254_740_991


class BuildError(ValueError):
    """Raised when source or generated procurement data is invalid."""


def field(
    kind: str,
    *,
    nullable: bool = False,
    mutable: bool = False,
    values: list[str] | None = None,
    scale: int | None = None,
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "type": kind,
        "nullable": nullable,
        "mutable": mutable,
    }
    if values is not None:
        result["values"] = values
    if scale is not None:
        result["scale"] = scale
    return result


def resource(
    key: str,
    fields: dict[str, dict[str, Any]],
    *,
    required: list[str],
    mutable: bool = False,
    child_only: bool = False,
    status_field: str | None = None,
    terminal_statuses: list[str] | None = None,
    finders: dict[str, list[str]] | None = None,
    expansions: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    return {
        "key": key,
        "fields": fields,
        "requiredOnCreate": required,
        "mutable": mutable,
        "childOnly": child_only,
        "statusField": status_field,
        "terminalStatuses": terminal_statuses or [],
        "finders": finders or {},
        "expansions": expansions or {},
    }


REQ_STATUSES = [
    "Draft",
    "Pending Approval",
    "Approved",
    "Rejected",
    "Withdrawn",
    "Partially Ordered",
    "Ordered",
]
PO_STATUSES = [
    "Draft",
    "Pending Approval",
    "Open",
    "Closed for Receiving",
    "Closed",
    "Canceled",
]

SCHEMA: dict[str, Any] = {
    "schemaVersion": "1.0.0",
    "compatibilityTarget": "Oracle Fusion Cloud Procurement REST APIs",
    "compatibilityProfile": "public-docs-subset",
    "apiVersion": API_VERSION,
    "basePath": f"{API_PREFIX}/",
    "canonicalHost": HOST,
    "query": {
        "parameters": [
            "fields",
            "expand",
            "onlyData",
            "limit",
            "offset",
            "orderBy",
            "q",
            "finder",
        ],
        "maximumLimit": 500,
        "defaultLimit": 25,
        "qOperators": ["=", "!=", "<", "<=", ">", ">="],
        "booleanOperators": ["AND", "OR"],
    },
    "resources": {
        "suppliers": resource(
            "SupplierId",
            {
                "SupplierId": field("id"),
                "SupplierNumber": field("string"),
                "Supplier": field("string", mutable=True),
                "Status": field("string", mutable=True, values=["Active", "Inactive"]),
                "CountryCode": field("string", mutable=True),
                "CurrencyCode": field("string", mutable=True),
                "Email": field("string", mutable=True),
                "Phone": field("string", mutable=True),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=["SupplierNumber", "Supplier", "CountryCode", "CurrencyCode"],
            mutable=True,
            status_field="Status",
            terminal_statuses=["Inactive"],
            finders={
                "BySupplierNumber": ["SupplierNumber"],
                "ActiveSuppliers": [],
            },
            expansions={
                "sites": {
                    "resource": "supplierSites",
                    "foreignKey": "SupplierId",
                }
            },
        ),
        "supplierSites": resource(
            "SupplierSiteId",
            {
                "SupplierSiteId": field("id"),
                "SupplierId": field("id"),
                "SupplierNumber": field("string"),
                "SupplierName": field("string"),
                "SiteCode": field("string"),
                "ProcurementBUId": field("id"),
                "ProcurementBU": field("string"),
                "PurchasingSiteFlag": field("boolean", mutable=True),
                "PaySiteFlag": field("boolean", mutable=True),
                "CurrencyCode": field("string", mutable=True),
                "Address": field("string", mutable=True),
                "Status": field("string", mutable=True, values=["Active", "Inactive"]),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=["SupplierId", "SiteCode", "ProcurementBUId", "CurrencyCode"],
            mutable=True,
            status_field="Status",
            terminal_statuses=["Inactive"],
            finders={"BySupplier": ["SupplierId"], "BySiteCode": ["SiteCode"]},
        ),
        "procurementAgents": resource(
            "ProcurementAgentId",
            {
                "ProcurementAgentId": field("id"),
                "AgentNumber": field("string"),
                "DisplayName": field("string"),
                "Email": field("string"),
                "BusinessUnitId": field("id"),
                "BusinessUnit": field("string"),
                "Role": field("string"),
                "ApprovalLimitMinor": field("integer"),
                "CurrencyCode": field("string"),
                "ActiveFlag": field("boolean"),
            },
            required=[],
            finders={"ByBusinessUnit": ["BusinessUnitId"], "ActiveAgents": []},
        ),
        "businessUnits": resource(
            "BusinessUnitId",
            {
                "BusinessUnitId": field("id"),
                "BusinessUnitCode": field("string"),
                "BusinessUnitName": field("string"),
                "ActiveFlag": field("boolean"),
            },
            required=[],
            finders={"ByCode": ["BusinessUnitCode"]},
        ),
        "inventoryOrganizations": resource(
            "InventoryOrganizationId",
            {
                "InventoryOrganizationId": field("id"),
                "OrganizationCode": field("string"),
                "OrganizationName": field("string"),
                "BusinessUnitId": field("id"),
                "BusinessUnit": field("string"),
                "ActiveFlag": field("boolean"),
            },
            required=[],
            finders={"ByBusinessUnit": ["BusinessUnitId"]},
            expansions={
                "deliverToLocations": {
                    "resource": "deliverToLocations",
                    "foreignKey": "InventoryOrganizationId",
                }
            },
        ),
        "deliverToLocations": resource(
            "DeliverToLocationId",
            {
                "DeliverToLocationId": field("id"),
                "LocationCode": field("string"),
                "LocationName": field("string"),
                "InventoryOrganizationId": field("id"),
                "InventoryOrganization": field("string"),
                "Address": field("string"),
                "ActiveFlag": field("boolean"),
            },
            required=[],
            finders={
                "ByInventoryOrganization": ["InventoryOrganizationId"],
                "ByCode": ["LocationCode"],
            },
        ),
        "requisitions": resource(
            "RequisitionHeaderId",
            {
                "RequisitionHeaderId": field("id"),
                "RequisitionNumber": field("string"),
                "Description": field("string", mutable=True),
                "BusinessUnitId": field("id", mutable=True),
                "BusinessUnit": field("string"),
                "RequesterId": field("id", mutable=True),
                "Requester": field("string"),
                "CurrencyCode": field("string"),
                "Status": field("string", values=REQ_STATUSES),
                "Justification": field("string", nullable=True, mutable=True),
                "TotalAmount": field("decimal", scale=2),
                "TotalAmountMinor": field("integer"),
                "CreationDate": field("datetime"),
                "SubmittedDate": field("datetime", nullable=True),
                "ApprovalDate": field("datetime", nullable=True),
                "LastUpdateDate": field("datetime"),
            },
            required=["Description", "BusinessUnitId", "RequesterId", "CurrencyCode"],
            mutable=True,
            status_field="Status",
            terminal_statuses=["Rejected", "Withdrawn", "Ordered"],
            finders={
                "ByDocumentNumber": ["RequisitionNumber"],
                "PendingApproval": [],
                "ApprovedWithOpenQuantity": [],
            },
            expansions={
                "lines": {
                    "resource": "requisitionLines",
                    "foreignKey": "RequisitionHeaderId",
                },
                "approvalTasks": {
                    "resource": "approvalTasks",
                    "foreignKey": "DocumentId",
                },
                "documentHistory": {
                    "resource": "documentHistory",
                    "foreignKey": "DocumentId",
                },
            },
        ),
        "requisitionLines": resource(
            "RequisitionLineId",
            {
                "RequisitionLineId": field("id"),
                "RequisitionHeaderId": field("id"),
                "LineNumber": field("integer"),
                "ItemNumber": field("string", mutable=True),
                "ItemDescription": field("string", mutable=True),
                "CategoryCode": field("string", mutable=True),
                "Quantity": field("decimal", mutable=True, scale=3),
                "OrderedQuantity": field("decimal", scale=3),
                "OpenQuantity": field("decimal", scale=3),
                "UOMCode": field("string", mutable=True),
                "UnitPrice": field("decimal", mutable=True, scale=2),
                "LineAmount": field("decimal", scale=2),
                "LineAmountMinor": field("integer"),
                "SupplierId": field("id", mutable=True),
                "SupplierName": field("string"),
                "SupplierSiteId": field("id", mutable=True),
                "DeliverToLocationId": field("id", mutable=True),
                "NeedByDate": field("datetime", mutable=True),
                "Status": field("string"),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[
                "ItemNumber",
                "ItemDescription",
                "CategoryCode",
                "Quantity",
                "UOMCode",
                "UnitPrice",
                "SupplierId",
                "SupplierSiteId",
                "DeliverToLocationId",
                "NeedByDate",
            ],
            mutable=True,
            child_only=True,
            status_field="Status",
        ),
        "purchaseOrders": resource(
            "POHeaderId",
            {
                "POHeaderId": field("id"),
                "OrderNumber": field("string"),
                "Description": field("string"),
                "SupplierId": field("id"),
                "SupplierName": field("string"),
                "SupplierSiteId": field("id"),
                "ProcurementBUId": field("id"),
                "ProcurementBU": field("string"),
                "ProcurementAgentId": field("id"),
                "ProcurementAgent": field("string"),
                "CurrencyCode": field("string"),
                "Status": field("string", values=PO_STATUSES),
                "DocumentStyle": field("string"),
                "TotalAmount": field("decimal", scale=2),
                "TotalAmountMinor": field("integer"),
                "OrderedQuantity": field("decimal", scale=3),
                "ReceivedQuantity": field("decimal", scale=3),
                "ReturnedQuantity": field("decimal", scale=3),
                "OpenQuantity": field("decimal", scale=3),
                "CreationDate": field("datetime"),
                "SubmittedDate": field("datetime", nullable=True),
                "ApprovalDate": field("datetime", nullable=True),
                "ClosedDate": field("datetime", nullable=True),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            mutable=False,
            status_field="Status",
            terminal_statuses=["Closed for Receiving", "Canceled"],
            finders={
                "ByDocumentNumber": ["OrderNumber"],
                "OpenOrders": [],
                "ReceiptsDue": [],
            },
            expansions={
                "lines": {
                    "resource": "purchaseOrderLines",
                    "foreignKey": "POHeaderId",
                },
                "approvalTasks": {
                    "resource": "approvalTasks",
                    "foreignKey": "DocumentId",
                },
                "documentHistory": {
                    "resource": "documentHistory",
                    "foreignKey": "DocumentId",
                },
            },
        ),
        "purchaseOrderLines": resource(
            "POLineId",
            {
                "POLineId": field("id"),
                "POHeaderId": field("id"),
                "RequisitionHeaderId": field("id"),
                "RequisitionLineId": field("id"),
                "LineNumber": field("integer"),
                "ItemNumber": field("string"),
                "ItemDescription": field("string"),
                "CategoryCode": field("string"),
                "OrderedQuantity": field("decimal", scale=3),
                "ReceivedQuantity": field("decimal", scale=3),
                "ReturnedQuantity": field("decimal", scale=3),
                "NetReceivedQuantity": field("decimal", scale=3),
                "OpenQuantity": field("decimal", scale=3),
                "UOMCode": field("string"),
                "UnitPrice": field("decimal", scale=2),
                "LineAmount": field("decimal", scale=2),
                "LineAmountMinor": field("integer"),
                "Status": field("string"),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            child_only=True,
            expansions={
                "schedules": {
                    "resource": "purchaseOrderSchedules",
                    "foreignKey": "POLineId",
                }
            },
        ),
        "purchaseOrderSchedules": resource(
            "ScheduleId",
            {
                "ScheduleId": field("id"),
                "POHeaderId": field("id"),
                "POLineId": field("id"),
                "ShipmentNumber": field("integer"),
                "Quantity": field("decimal", scale=3),
                "ReceivedQuantity": field("decimal", scale=3),
                "ReturnedQuantity": field("decimal", scale=3),
                "OpenQuantity": field("decimal", scale=3),
                "DeliverToLocationId": field("id"),
                "InventoryOrganizationId": field("id"),
                "NeedByDate": field("datetime"),
                "Status": field("string"),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            child_only=True,
            expansions={
                "distributions": {
                    "resource": "purchaseOrderDistributions",
                    "foreignKey": "ScheduleId",
                }
            },
        ),
        "purchaseOrderDistributions": resource(
            "DistributionId",
            {
                "DistributionId": field("id"),
                "POHeaderId": field("id"),
                "POLineId": field("id"),
                "ScheduleId": field("id"),
                "DistributionNumber": field("integer"),
                "Quantity": field("decimal", scale=3),
                "Amount": field("decimal", scale=2),
                "AmountMinor": field("integer"),
                "BusinessUnitId": field("id"),
                "ChargeAccount": field("string"),
            },
            required=[],
            child_only=True,
        ),
        "receivingReceiptRequests": resource(
            "ReceiptRequestId",
            {
                "ReceiptRequestId": field("id"),
                "POHeaderId": field("id"),
                "OrderNumber": field("string"),
                "POLineId": field("id"),
                "ScheduleId": field("id"),
                "ItemNumber": field("string"),
                "SupplierId": field("id"),
                "SupplierName": field("string"),
                "InventoryOrganizationId": field("id"),
                "DeliverToLocationId": field("id"),
                "RequestedQuantity": field("decimal", scale=3),
                "ReceivedQuantity": field("decimal", scale=3),
                "OpenQuantity": field("decimal", scale=3),
                "UOMCode": field("string"),
                "NeedByDate": field("datetime"),
                "Status": field("string", values=["Not Ready", "Open", "Closed", "On Hold"]),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            finders={"OpenReceiptRequests": [], "ByPurchaseOrder": ["POHeaderId"]},
        ),
        "receipts": resource(
            "ReceiptHeaderId",
            {
                "ReceiptHeaderId": field("id"),
                "ReceiptNumber": field("string"),
                "POHeaderId": field("id"),
                "OrderNumber": field("string"),
                "SupplierId": field("id"),
                "SupplierName": field("string"),
                "BusinessUnitId": field("id"),
                "InventoryOrganizationId": field("id"),
                "ReceiptDate": field("datetime"),
                "PackingSlip": field("string", nullable=True),
                "Status": field("string", values=["Received", "Partially Returned", "Returned"]),
                "LineCount": field("integer"),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            status_field="Status",
            terminal_statuses=["Returned"],
            finders={"ByPurchaseOrder": ["POHeaderId"], "RecentReceipts": []},
            expansions={
                "lines": {
                    "resource": "receiptLines",
                    "foreignKey": "ReceiptHeaderId",
                },
                "documentHistory": {
                    "resource": "documentHistory",
                    "foreignKey": "DocumentId",
                },
            },
        ),
        "receiptLines": resource(
            "ReceiptLineId",
            {
                "ReceiptLineId": field("id"),
                "ReceiptHeaderId": field("id"),
                "POHeaderId": field("id"),
                "POLineId": field("id"),
                "ScheduleId": field("id"),
                "LineNumber": field("integer"),
                "ItemNumber": field("string"),
                "ReceivedQuantity": field("decimal", scale=3),
                "ReturnedQuantity": field("decimal", scale=3),
                "NetQuantity": field("decimal", scale=3),
                "UOMCode": field("string"),
                "InventoryOrganizationId": field("id"),
                "DeliverToLocationId": field("id"),
                "Status": field("string"),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            child_only=True,
        ),
        "supplierInvoices": resource(
            "InvoiceId",
            {
                "InvoiceId": field("id"),
                "InvoiceNumber": field("string"),
                "POHeaderId": field("id"),
                "OrderNumber": field("string"),
                "SupplierId": field("id"),
                "SupplierName": field("string"),
                "SupplierSiteId": field("id"),
                "BusinessUnitId": field("id"),
                "CurrencyCode": field("string"),
                "InvoiceDate": field("datetime"),
                "AccountingDate": field("datetime"),
                "Status": field("string", values=["Unvalidated", "Validated", "On Hold", "Paid"]),
                "InvoiceAmount": field("decimal", scale=2),
                "InvoiceAmountMinor": field("integer"),
                "PaidAmount": field("decimal", scale=2),
                "PaidAmountMinor": field("integer"),
                "PaymentDate": field("datetime", nullable=True),
                "CreationDate": field("datetime"),
                "LastUpdateDate": field("datetime"),
            },
            required=[],
            status_field="Status",
            terminal_statuses=["Paid"],
            finders={
                "ByInvoiceNumber": ["InvoiceNumber"],
                "UnmatchedInvoices": [],
                "ByPurchaseOrder": ["POHeaderId"],
            },
            expansions={
                "lines": {
                    "resource": "supplierInvoiceLines",
                    "foreignKey": "InvoiceId",
                }
            },
        ),
        "supplierInvoiceLines": resource(
            "InvoiceLineId",
            {
                "InvoiceLineId": field("id"),
                "InvoiceId": field("id"),
                "POHeaderId": field("id"),
                "POLineId": field("id"),
                "ReceiptLineId": field("id"),
                "LineNumber": field("integer"),
                "ItemNumber": field("string"),
                "Quantity": field("decimal", scale=3),
                "UOMCode": field("string"),
                "UnitPrice": field("decimal", scale=2),
                "LineAmount": field("decimal", scale=2),
                "LineAmountMinor": field("integer"),
                "MatchStatus": field("string", values=["Unmatched", "Matched", "On Hold"]),
            },
            required=[],
            child_only=True,
        ),
        "approvalTasks": resource(
            "ApprovalTaskId",
            {
                "ApprovalTaskId": field("id"),
                "DocumentType": field("string", values=["Requisition", "Purchase Order"]),
                "DocumentId": field("id"),
                "DocumentNumber": field("string"),
                "TaskOrder": field("integer"),
                "AssigneeId": field("id"),
                "Assignee": field("string"),
                "Status": field("string", values=["Assigned", "Approved", "Rejected", "Canceled"]),
                "AssignedDate": field("datetime"),
                "CompletedDate": field("datetime", nullable=True),
                "Comment": field("string", nullable=True),
            },
            required=[],
            status_field="Status",
            terminal_statuses=["Approved", "Rejected", "Canceled"],
            finders={
                "PendingForAssignee": ["AssigneeId"],
                "ByDocument": ["DocumentId"],
            },
        ),
        "documentHistory": resource(
            "HistoryId",
            {
                "HistoryId": field("id"),
                "DocumentType": field("string"),
                "DocumentId": field("id"),
                "DocumentNumber": field("string"),
                "Sequence": field("integer"),
                "Action": field("string"),
                "FromStatus": field("string", nullable=True),
                "ToStatus": field("string"),
                "ActorId": field("id", nullable=True),
                "Actor": field("string"),
                "Comment": field("string", nullable=True),
                "ActionDate": field("datetime"),
            },
            required=[],
            finders={"ByDocument": ["DocumentId"]},
        ),
    },
    "lifecycles": {
        "requisitions": {
            "transitions": {
                "Draft": ["Pending Approval"],
                "Pending Approval": [
                    "Pending Approval",
                    "Approved",
                    "Rejected",
                    "Withdrawn",
                ],
                "Approved": ["Partially Ordered", "Ordered"],
                "Partially Ordered": ["Partially Ordered", "Ordered"],
            },
            "terminalStatuses": ["Rejected", "Withdrawn", "Ordered"],
        },
        "purchaseOrders": {
            "transitions": {
                "Draft": ["Pending Approval", "Canceled"],
                "Pending Approval": ["Open", "Canceled"],
                "Open": ["Open", "Closed for Receiving", "Closed", "Canceled"],
                "Closed": ["Open"],
                "Closed for Receiving": ["Closed for Receiving"],
            },
            "terminalStatuses": ["Closed for Receiving", "Canceled"],
        },
        "receipts": {
            "transitions": {
                "Received": ["Partially Returned", "Returned"],
                "Partially Returned": ["Partially Returned", "Returned"],
            },
            "terminalStatuses": ["Returned"],
        },
    },
    "actions": {
        "requisitions": {
            "submit": {"body": [], "etag": True},
            "withdraw": {"body": ["Comment?"], "etag": True},
            "approve": {"body": ["ActorId", "Comment?"], "etag": True},
            "reject": {"body": ["ActorId", "Comment"], "etag": True},
            "createPurchaseOrder": {
                "body": ["lines?", "ProcurementAgentId?"],
                "etag": True,
            },
        },
        "purchaseOrders": {
            "submit": {"body": [], "etag": True},
            "approve": {"body": ["ActorId", "Comment?"], "etag": True},
            "cancel": {"body": ["Reason"], "etag": True},
            "close": {"body": ["Reason", "Mode?"], "etag": True},
            "receive": {
                "body": ["InventoryOrganizationId", "lines", "PackingSlip?"],
                "etag": True,
            },
        },
        "receipts": {
            "return": {"body": ["Reason", "lines"], "etag": True}
        },
    },
    "approvalPolicy": {
        "label": "simulator policy",
        "highValueThresholdMinor": 1_000_000,
        "currency": "USD",
        "description": (
            "Requisition approval requires one assigned approver at or below "
            "USD 10,000; a second Procurement Manager approval is required above "
            "that amount. Purchase orders use one manager step."
        ),
    },
}


def require_lifecycle_transition(
    lifecycle: str, from_status: str, to_status: str, path: str
) -> None:
    allowed = SCHEMA["lifecycles"][lifecycle]["transitions"].get(from_status, [])
    if to_status not in allowed:
        raise BuildError(
            f"{path} has undeclared {lifecycle} transition "
            f"{from_status!r} -> {to_status!r}"
        )


def requisition_line_status(header_status: str, open_quantity: Decimal) -> str:
    if header_status in {"Partially Ordered", "Ordered"}:
        return "Ordered" if open_quantity == 0 else "Partially Ordered"
    return header_status


def purchase_order_child_status(po_status: str, open_quantity: Decimal) -> str:
    if po_status in {"Draft", "Pending Approval", "Canceled", "Closed for Receiving"}:
        return po_status
    if po_status == "Closed":
        return "Closed"
    return "Closed" if open_quantity == 0 else "Open"


def receipt_request_status(po_status: str, open_quantity: Decimal) -> str:
    if po_status == "Draft":
        return "Not Ready"
    if po_status in {"Pending Approval", "Canceled"}:
        return "On Hold"
    if po_status in {"Closed", "Closed for Receiving"} or open_quantity == 0:
        return "Closed"
    return "Open"


def canonical_json(value: Any) -> str:
    return (
        json.dumps(
            value,
            allow_nan=False,
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
            separators=(",", ": "),
        )
        + "\n"
    )


def compact_json(value: Any) -> str:
    return json.dumps(
        value,
        allow_nan=False,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def assert_json(value: Any, path: str = "$", seen: set[int] | None = None) -> None:
    if value is None or isinstance(value, (str, bool)):
        return
    if type(value) is int:
        if abs(value) > MAX_SAFE_INTEGER:
            raise BuildError(f"{path} exceeds the safe JSON integer range")
        return
    if type(value) is float:
        if not math.isfinite(value):
            raise BuildError(f"{path} contains a non-finite number")
        return
    if seen is None:
        seen = set()
    if isinstance(value, list):
        identity = id(value)
        if identity in seen:
            raise BuildError(f"{path} contains a recursive list")
        seen.add(identity)
        for index, item in enumerate(value):
            assert_json(item, f"{path}[{index}]", seen)
        seen.remove(identity)
        return
    if isinstance(value, dict):
        identity = id(value)
        if identity in seen:
            raise BuildError(f"{path} contains a recursive object")
        seen.add(identity)
        for key, item in value.items():
            if not isinstance(key, str):
                raise BuildError(f"{path} contains a non-string key")
            assert_json(item, f"{path}.{key}", seen)
        seen.remove(identity)
        return
    raise BuildError(f"{path} contains unsupported {type(value).__name__}")


def parse_epoch(value: str) -> datetime:
    if not isinstance(value, str) or not UTC_PATTERN.fullmatch(value):
        raise BuildError("source epoch must be canonical UTC with milliseconds")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise BuildError("source epoch is not a calendar datetime") from error
    return parsed.astimezone(timezone.utc)


def iso(value: datetime) -> str:
    return (
        value.astimezone(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def money(value: Decimal | str | int) -> str:
    return str(Decimal(value).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def quantity(value: Decimal | str | int) -> str:
    return str(Decimal(value).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP))


def minor(value: Decimal | str | int) -> int:
    return int((Decimal(value) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def require_exact_keys(value: Any, expected: set[str], path: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != expected:
        raise BuildError(f"{path} does not match the source contract")
    return value


def require_text(value: Any, path: str, maximum: int = 200) -> str:
    if (
        not isinstance(value, str)
        or value != value.strip()
        or not value
        or len(value) > maximum
    ):
        raise BuildError(f"{path} must be a non-empty trimmed string")
    return value


def require_unique(records: list[dict[str, Any]], fields: list[str], path: str) -> None:
    for field_name in fields:
        values = [record[field_name] for record in records]
        if len(values) != len(set(values)):
            raise BuildError(f"{path}.{field_name} values must be unique")


def validate_source(source: dict[str, Any]) -> None:
    assert_json(source)
    require_exact_keys(
        source,
        {
            "profile",
            "epoch",
            "namespace",
            "tenant",
            "businessUnits",
            "agents",
            "inventoryOrganizations",
            "locations",
            "suppliers",
            "items",
        },
        "source",
    )
    if source["profile"] != "oracle-fusion-procurement-public-docs-subset":
        raise BuildError("source.profile is not the supported compatibility profile")
    parse_epoch(source["epoch"])
    try:
        uuid.UUID(require_text(source["namespace"], "source.namespace", 36))
    except ValueError as error:
        raise BuildError("source.namespace must be a UUID") from error
    tenant = require_exact_keys(
        source["tenant"],
        {
            "name",
            "url",
            "currency",
            "language",
            "timeZone",
            "address",
            "supportEmail",
            "supportPhone",
        },
        "source.tenant",
    )
    if tenant["name"] != "Meridian Grove Manufacturing" or tenant["url"] != HOST:
        raise BuildError("tenant identity must remain the fictional Meridian Grove tenant")
    if tenant["currency"] != "USD" or tenant["timeZone"] != "UTC":
        raise BuildError("this fixture requires USD and UTC")
    for key, value in tenant.items():
        require_text(value, f"source.tenant.{key}")
    if not tenant["supportEmail"].endswith(".example"):
        raise BuildError("tenant support email must use .example")
    if not PHONE_PATTERN.fullmatch(tenant["supportPhone"]):
        raise BuildError("tenant support phone must use the reserved fixture range")

    contracts = {
        "businessUnits": (
            3,
            {"key", "code", "name"},
            ["key", "code"],
        ),
        "agents": (
            5,
            {
                "key",
                "number",
                "displayName",
                "email",
                "businessUnitKey",
                "role",
                "approvalLimitMinor",
            },
            ["key", "number", "email"],
        ),
        "inventoryOrganizations": (
            4,
            {"key", "code", "name", "businessUnitKey"},
            ["key", "code"],
        ),
        "locations": (
            10,
            {
                "key",
                "code",
                "name",
                "inventoryOrganizationKey",
                "address",
            },
            ["key", "code"],
        ),
        "suppliers": (
            12,
            {
                "key",
                "number",
                "name",
                "country",
                "currency",
                "email",
                "phone",
            },
            ["key", "number", "name", "email"],
        ),
        "items": (
            15,
            {
                "key",
                "number",
                "description",
                "category",
                "uom",
                "unitPrice",
            },
            ["key", "number"],
        ),
    }
    for collection_name, (count, keys, unique_fields) in contracts.items():
        records = source[collection_name]
        if not isinstance(records, list) or len(records) != count:
            raise BuildError(f"source.{collection_name} must contain {count} records")
        for index, record_value in enumerate(records):
            record = require_exact_keys(
                record_value, keys, f"source.{collection_name}[{index}]"
            )
            for key, value in record.items():
                if key == "approvalLimitMinor":
                    if type(value) is not int or value < 0:
                        raise BuildError("approval limits must be nonnegative integer minor units")
                else:
                    require_text(value, f"source.{collection_name}[{index}].{key}")
        require_unique(records, unique_fields, f"source.{collection_name}")

    bu_keys = {item["key"] for item in source["businessUnits"]}
    org_keys = {item["key"] for item in source["inventoryOrganizations"]}
    for agent in source["agents"]:
        if agent["businessUnitKey"] not in bu_keys:
            raise BuildError("agent business unit does not resolve")
        if not agent["email"].endswith("@meridiangrove.example"):
            raise BuildError("agent email must use the fictional tenant domain")
    for org in source["inventoryOrganizations"]:
        if org["businessUnitKey"] not in bu_keys:
            raise BuildError("inventory organization business unit does not resolve")
    for location in source["locations"]:
        if location["inventoryOrganizationKey"] not in org_keys:
            raise BuildError("location inventory organization does not resolve")
    for supplier in source["suppliers"]:
        if not supplier["email"].endswith(".example"):
            raise BuildError("supplier email must use .example")
        if not PHONE_PATTERN.fullmatch(supplier["phone"]):
            raise BuildError("supplier phone must use the reserved fixture range")
    for item in source["items"]:
        try:
            price = Decimal(item["unitPrice"])
        except InvalidOperation as error:
            raise BuildError("item unit price must be decimal") from error
        if money(price) != item["unitPrice"] or price <= 0:
            raise BuildError("item unit price must be a positive canonical two-place decimal")


def build_records(source: dict[str, Any]) -> tuple[dict[str, list[dict[str, Any]]], dict[str, int]]:
    namespace = uuid.UUID(source["namespace"])
    epoch = parse_epoch(source["epoch"])
    records: dict[str, list[dict[str, Any]]] = {
        name: [] for name in SCHEMA["resources"]
    }

    def rid(entity: str, semantic_key: str) -> str:
        return str(uuid.uuid5(namespace, f"static-oracle-fusion/{entity}/{semantic_key}"))

    def timestamp(days: int = 0, hours: int = 0, minutes: int = 0) -> str:
        return iso(epoch + timedelta(days=days, hours=hours, minutes=minutes))

    bu_by_key: dict[str, dict[str, Any]] = {}
    for index, item in enumerate(source["businessUnits"]):
        record_value = {
            "BusinessUnitId": rid("businessUnits", item["key"]),
            "BusinessUnitCode": item["code"],
            "BusinessUnitName": item["name"],
            "ActiveFlag": True,
        }
        records["businessUnits"].append(record_value)
        bu_by_key[item["key"]] = record_value

    agent_by_key: dict[str, dict[str, Any]] = {}
    for item in source["agents"]:
        bu = bu_by_key[item["businessUnitKey"]]
        record_value = {
            "ProcurementAgentId": rid("procurementAgents", item["key"]),
            "AgentNumber": item["number"],
            "DisplayName": item["displayName"],
            "Email": item["email"],
            "BusinessUnitId": bu["BusinessUnitId"],
            "BusinessUnit": bu["BusinessUnitName"],
            "Role": item["role"],
            "ApprovalLimitMinor": item["approvalLimitMinor"],
            "CurrencyCode": "USD",
            "ActiveFlag": True,
        }
        records["procurementAgents"].append(record_value)
        agent_by_key[item["key"]] = record_value

    org_by_key: dict[str, dict[str, Any]] = {}
    for item in source["inventoryOrganizations"]:
        bu = bu_by_key[item["businessUnitKey"]]
        record_value = {
            "InventoryOrganizationId": rid("inventoryOrganizations", item["key"]),
            "OrganizationCode": item["code"],
            "OrganizationName": item["name"],
            "BusinessUnitId": bu["BusinessUnitId"],
            "BusinessUnit": bu["BusinessUnitName"],
            "ActiveFlag": True,
        }
        records["inventoryOrganizations"].append(record_value)
        org_by_key[item["key"]] = record_value

    location_by_key: dict[str, dict[str, Any]] = {}
    for item in source["locations"]:
        org = org_by_key[item["inventoryOrganizationKey"]]
        record_value = {
            "DeliverToLocationId": rid("deliverToLocations", item["key"]),
            "LocationCode": item["code"],
            "LocationName": item["name"],
            "InventoryOrganizationId": org["InventoryOrganizationId"],
            "InventoryOrganization": org["OrganizationName"],
            "Address": item["address"],
            "ActiveFlag": True,
        }
        records["deliverToLocations"].append(record_value)
        location_by_key[item["key"]] = record_value

    supplier_by_key: dict[str, dict[str, Any]] = {}
    sites_by_supplier: dict[str, list[dict[str, Any]]] = defaultdict(list)
    site_ordinal = 0
    for index, item in enumerate(source["suppliers"]):
        created = timestamp(days=-120 + index)
        supplier = {
            "SupplierId": rid("suppliers", item["key"]),
            "SupplierNumber": item["number"],
            "Supplier": item["name"],
            "Status": "Active",
            "CountryCode": item["country"],
            "CurrencyCode": item["currency"],
            "Email": item["email"],
            "Phone": item["phone"],
            "CreationDate": created,
            "LastUpdateDate": created,
        }
        records["suppliers"].append(supplier)
        supplier_by_key[item["key"]] = supplier
        site_count = 2 if index < 8 else 1
        for site_index in range(site_count):
            bu = records["businessUnits"][(index + site_index) % 3]
            suffix = ["PRIMARY", "WEST"][site_index]
            site_ordinal += 1
            site = {
                "SupplierSiteId": rid(
                    "supplierSites", f"{item['key']}-{suffix.lower()}"
                ),
                "SupplierId": supplier["SupplierId"],
                "SupplierNumber": supplier["SupplierNumber"],
                "SupplierName": supplier["Supplier"],
                "SiteCode": f"{item['number']}-{suffix}",
                "ProcurementBUId": bu["BusinessUnitId"],
                "ProcurementBU": bu["BusinessUnitName"],
                "PurchasingSiteFlag": True,
                "PaySiteFlag": site_index == 0,
                "CurrencyCode": item["currency"],
                "Address": (
                    f"{600 + site_ordinal} Example Supplier Lane, "
                    f"Fixture City, {'OH' if site_index == 0 else 'OR'} 00000"
                ),
                "Status": "Active",
                "CreationDate": created,
                "LastUpdateDate": created,
            }
            records["supplierSites"].append(site)
            sites_by_supplier[supplier["SupplierId"]].append(site)

    history_sequence: defaultdict[str, int] = defaultdict(int)

    def add_history(
        document_type: str,
        document_id: str,
        document_number: str,
        action: str,
        from_status: str | None,
        to_status: str,
        actor: dict[str, Any] | None,
        action_date: str,
        comment: str | None = None,
    ) -> None:
        history_sequence[document_id] += 1
        sequence = history_sequence[document_id]
        records["documentHistory"].append(
            {
                "HistoryId": rid(
                    "documentHistory", f"{document_id}-{sequence:03d}-{action}"
                ),
                "DocumentType": document_type,
                "DocumentId": document_id,
                "DocumentNumber": document_number,
                "Sequence": sequence,
                "Action": action,
                "FromStatus": from_status,
                "ToStatus": to_status,
                "ActorId": actor["ProcurementAgentId"] if actor else None,
                "Actor": actor["DisplayName"] if actor else "Procurement Simulator",
                "Comment": comment,
                "ActionDate": action_date,
            }
        )

    def add_approval(
        document_type: str,
        document_id: str,
        document_number: str,
        task_order: int,
        assignee: dict[str, Any],
        status: str,
        assigned_date: str,
        completed_date: str | None,
        comment: str | None,
    ) -> None:
        records["approvalTasks"].append(
            {
                "ApprovalTaskId": rid(
                    "approvalTasks", f"{document_id}-{task_order:02d}"
                ),
                "DocumentType": document_type,
                "DocumentId": document_id,
                "DocumentNumber": document_number,
                "TaskOrder": task_order,
                "AssigneeId": assignee["ProcurementAgentId"],
                "Assignee": assignee["DisplayName"],
                "Status": status,
                "AssignedDate": assigned_date,
                "CompletedDate": completed_date,
                "Comment": comment,
            }
        )

    requisition_statuses = (
        ["Draft"] * 3
        + ["Pending Approval"] * 4
        + ["Approved"] * 8
        + ["Rejected"] * 2
        + ["Withdrawn"]
    )
    requisition_by_index: list[dict[str, Any]] = []
    requisition_lines_by_header: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for req_index, status in enumerate(requisition_statuses):
        number = f"REQ-MG-2026-{req_index + 1:04d}"
        req_id = rid("requisitions", number)
        bu = records["businessUnits"][req_index % 3]
        eligible_agents = [
            agent
            for agent in records["procurementAgents"]
            if agent["BusinessUnitId"] == bu["BusinessUnitId"]
        ]
        requester = eligible_agents[req_index % len(eligible_agents)]
        supplier = records["suppliers"][req_index % 12]
        site = sites_by_supplier[supplier["SupplierId"]][0]
        created = timestamp(days=-45 + req_index, hours=req_index % 4)
        submitted = (
            timestamp(days=-44 + req_index, hours=req_index % 4)
            if status not in {"Draft"}
            else None
        )
        approved = (
            timestamp(days=-43 + req_index, hours=req_index % 4)
            if status == "Approved"
            else None
        )
        line_count = 3 if req_index % 2 == 0 else 2
        line_values: list[dict[str, Any]] = []
        total = Decimal("0")
        for line_index in range(line_count):
            item = source["items"][(req_index * 2 + line_index) % len(source["items"])]
            eligible_locations = [
                location
                for location in records["deliverToLocations"]
                if next(
                    org
                    for org in records["inventoryOrganizations"]
                    if org["InventoryOrganizationId"]
                    == location["InventoryOrganizationId"]
                )["BusinessUnitId"]
                == bu["BusinessUnitId"]
            ]
            location = eligible_locations[req_index % len(eligible_locations)]
            qty = Decimal(12 + ((req_index * 7 + line_index * 5) % 29))
            price = Decimal(item["unitPrice"])
            amount = qty * price
            total += amount
            line_id = rid("requisitionLines", f"{number}-{line_index + 1}")
            line = {
                "RequisitionLineId": line_id,
                "RequisitionHeaderId": req_id,
                "LineNumber": line_index + 1,
                "ItemNumber": item["number"],
                "ItemDescription": item["description"],
                "CategoryCode": item["category"],
                "Quantity": quantity(qty),
                "OrderedQuantity": quantity(0),
                "OpenQuantity": quantity(qty),
                "UOMCode": item["uom"],
                "UnitPrice": money(price),
                "LineAmount": money(amount),
                "LineAmountMinor": minor(amount),
                "SupplierId": supplier["SupplierId"],
                "SupplierName": supplier["Supplier"],
                "SupplierSiteId": site["SupplierSiteId"],
                "DeliverToLocationId": location["DeliverToLocationId"],
                "NeedByDate": timestamp(days=10 + req_index + line_index),
                "Status": status,
                "CreationDate": created,
                "LastUpdateDate": approved or submitted or created,
            }
            line_values.append(line)
            records["requisitionLines"].append(line)
            requisition_lines_by_header[req_id].append(line)
        req = {
            "RequisitionHeaderId": req_id,
            "RequisitionNumber": number,
            "Description": f"Deterministic procurement request {req_index + 1:02d}",
            "BusinessUnitId": bu["BusinessUnitId"],
            "BusinessUnit": bu["BusinessUnitName"],
            "RequesterId": requester["ProcurementAgentId"],
            "Requester": requester["DisplayName"],
            "CurrencyCode": "USD",
            "Status": status,
            "Justification": (
                "Planned replenishment for the synthetic production schedule."
            ),
            "TotalAmount": money(total),
            "TotalAmountMinor": minor(total),
            "CreationDate": created,
            "SubmittedDate": submitted,
            "ApprovalDate": approved,
            "LastUpdateDate": approved or submitted or created,
        }
        records["requisitions"].append(req)
        requisition_by_index.append(req)
        add_history(
            "Requisition",
            req_id,
            number,
            "Created",
            None,
            "Draft",
            requester,
            created,
        )
        if submitted:
            add_history(
                "Requisition",
                req_id,
                number,
                "Submitted",
                "Draft",
                "Pending Approval",
                requester,
                submitted,
            )
            approver = eligible_agents[(req_index + 1) % len(eligible_agents)]
            completed = approved or (
                timestamp(days=-43 + req_index)
                if status in {"Rejected", "Withdrawn"}
                else None
            )
            task_status = {
                "Approved": "Approved",
                "Rejected": "Rejected",
                "Withdrawn": "Canceled",
            }.get(status, "Assigned")
            add_approval(
                "Requisition",
                req_id,
                number,
                1,
                approver,
                task_status,
                submitted,
                completed,
                (
                    "Synthetic fixture approval."
                    if task_status == "Approved"
                    else "Synthetic fixture decision."
                    if task_status in {"Rejected", "Canceled"}
                    else None
                ),
            )
            if status == "Approved":
                if minor(total) > SCHEMA["approvalPolicy"]["highValueThresholdMinor"]:
                    manager = records["procurementAgents"][0]
                    add_history(
                        "Requisition",
                        req_id,
                        number,
                        "Approval step 1",
                        "Pending Approval",
                        "Pending Approval",
                        approver,
                        approved or submitted,
                        "First approval under simulator policy.",
                    )
                    add_approval(
                        "Requisition",
                        req_id,
                        number,
                        2,
                        manager,
                        "Approved",
                        approved or submitted,
                        approved or submitted,
                        "Synthetic high-value manager approval.",
                    )
                    add_history(
                        "Requisition",
                        req_id,
                        number,
                        "Approved",
                        "Pending Approval",
                        "Approved",
                        manager,
                        approved or submitted,
                        "Second approval under simulator policy.",
                    )
                else:
                    add_history(
                        "Requisition",
                        req_id,
                        number,
                        "Approved",
                        "Pending Approval",
                        "Approved",
                        approver,
                        approved or submitted,
                        "Approved under simulator policy.",
                    )
            elif status == "Rejected":
                rejected_at = completed or submitted
                req["LastUpdateDate"] = rejected_at
                for line in line_values:
                    line["LastUpdateDate"] = rejected_at
                add_history(
                    "Requisition",
                    req_id,
                    number,
                    "Rejected",
                    "Pending Approval",
                    "Rejected",
                    approver,
                    rejected_at,
                    "Rejected fixture scenario.",
                )
            elif status == "Withdrawn":
                withdrawn_at = completed or submitted
                req["LastUpdateDate"] = withdrawn_at
                for line in line_values:
                    line["LastUpdateDate"] = withdrawn_at
                add_history(
                    "Requisition",
                    req_id,
                    number,
                    "Withdrawn",
                    "Pending Approval",
                    "Withdrawn",
                    requester,
                    withdrawn_at,
                    "Withdrawn fixture scenario.",
                )

    approved_indices = list(range(7, 15))
    po_assignments: list[tuple[int, int, int]] = []
    split_req_indices = {8, 10, 12, 14}
    for req_index in approved_indices:
        po_assignments.append((req_index, 0, 2 if req_index in split_req_indices else 1))
    for req_index in sorted(split_req_indices):
        po_assignments.append((req_index, 1, 2))

    po_statuses = [
        "Draft",
        "Pending Approval",
        "Open",
        "Open",
        "Open",
        "Open",
        "Open",
        "Closed for Receiving",
        "Closed",
        "Canceled",
        "Open",
        "Closed",
    ]
    po_by_index: list[dict[str, Any]] = []
    po_lines_by_header: dict[str, list[dict[str, Any]]] = defaultdict(list)
    schedule_by_line: dict[str, dict[str, Any]] = {}
    po_target_status: dict[str, str] = {}
    planned_close_date: dict[str, str] = {}
    for po_index, ((req_index, split_index, split_count), target_status) in enumerate(
        zip(po_assignments, po_statuses)
    ):
        req = requisition_by_index[req_index]
        conversion_from_status = req["Status"]
        req_lines = requisition_lines_by_header[req["RequisitionHeaderId"]]
        supplier = next(
            item
            for item in records["suppliers"]
            if item["SupplierId"] == req_lines[0]["SupplierId"]
        )
        site = next(
            item
            for item in records["supplierSites"]
            if item["SupplierSiteId"] == req_lines[0]["SupplierSiteId"]
        )
        bu = next(
            item
            for item in records["businessUnits"]
            if item["BusinessUnitId"] == req["BusinessUnitId"]
        )
        agent = next(
            item
            for item in records["procurementAgents"]
            if item["BusinessUnitId"] == bu["BusinessUnitId"]
        )
        number = f"PO-MG-2026-{po_index + 1:04d}"
        po_id = rid("purchaseOrders", number)
        created = timestamp(days=-24 + po_index, hours=po_index % 3)
        submitted = created if target_status != "Draft" else None
        approved = (
            timestamp(days=-23 + po_index, hours=po_index % 3)
            if target_status
            not in {"Draft", "Pending Approval", "Canceled"}
            else None
        )
        close_date = (
            timestamp(days=-3 + po_index % 2)
            if target_status in {"Closed", "Closed for Receiving"}
            else None
        )
        current_status = (
            target_status
            if target_status in {"Draft", "Pending Approval", "Canceled"}
            else "Open"
        )
        total = Decimal("0")
        ordered_total = Decimal("0")
        for line_index, req_line in enumerate(req_lines):
            requested = Decimal(req_line["Quantity"])
            if split_count == 1:
                ordered = requested
            else:
                first = Decimal(int(requested * Decimal("0.60")))
                ordered = first if split_index == 0 else requested - first
            line_amount = ordered * Decimal(req_line["UnitPrice"])
            total += line_amount
            ordered_total += ordered
            line_id = rid("purchaseOrderLines", f"{number}-{line_index + 1}")
            po_line = {
                "POLineId": line_id,
                "POHeaderId": po_id,
                "RequisitionHeaderId": req["RequisitionHeaderId"],
                "RequisitionLineId": req_line["RequisitionLineId"],
                "LineNumber": line_index + 1,
                "ItemNumber": req_line["ItemNumber"],
                "ItemDescription": req_line["ItemDescription"],
                "CategoryCode": req_line["CategoryCode"],
                "OrderedQuantity": quantity(ordered),
                "ReceivedQuantity": quantity(0),
                "ReturnedQuantity": quantity(0),
                "NetReceivedQuantity": quantity(0),
                "OpenQuantity": quantity(ordered),
                "UOMCode": req_line["UOMCode"],
                "UnitPrice": req_line["UnitPrice"],
                "LineAmount": money(line_amount),
                "LineAmountMinor": minor(line_amount),
                "Status": purchase_order_child_status(current_status, ordered),
                "CreationDate": created,
                "LastUpdateDate": approved or created,
            }
            records["purchaseOrderLines"].append(po_line)
            po_lines_by_header[po_id].append(po_line)
            schedule_id = rid("purchaseOrderSchedules", f"{number}-{line_index + 1}-1")
            location = next(
                item
                for item in records["deliverToLocations"]
                if item["DeliverToLocationId"] == req_line["DeliverToLocationId"]
            )
            schedule = {
                "ScheduleId": schedule_id,
                "POHeaderId": po_id,
                "POLineId": line_id,
                "ShipmentNumber": 1,
                "Quantity": quantity(ordered),
                "ReceivedQuantity": quantity(0),
                "ReturnedQuantity": quantity(0),
                "OpenQuantity": quantity(ordered),
                "DeliverToLocationId": location["DeliverToLocationId"],
                "InventoryOrganizationId": location["InventoryOrganizationId"],
                "NeedByDate": req_line["NeedByDate"],
                "Status": purchase_order_child_status(current_status, ordered),
                "CreationDate": created,
                "LastUpdateDate": approved or created,
            }
            records["purchaseOrderSchedules"].append(schedule)
            schedule_by_line[line_id] = schedule
            records["purchaseOrderDistributions"].append(
                {
                    "DistributionId": rid(
                        "purchaseOrderDistributions",
                        f"{number}-{line_index + 1}-1-1",
                    ),
                    "POHeaderId": po_id,
                    "POLineId": line_id,
                    "ScheduleId": schedule_id,
                    "DistributionNumber": 1,
                    "Quantity": quantity(ordered),
                    "Amount": money(line_amount),
                    "AmountMinor": minor(line_amount),
                    "BusinessUnitId": bu["BusinessUnitId"],
                    "ChargeAccount": f"01-{4100 + req_index:04d}-{100 + line_index:03d}-000",
                }
            )
            req_line["OrderedQuantity"] = quantity(
                Decimal(req_line["OrderedQuantity"]) + ordered
            )
            req_line["OpenQuantity"] = quantity(
                Decimal(req_line["Quantity"]) - Decimal(req_line["OrderedQuantity"])
            )
            req_line["Status"] = (
                "Ordered"
                if Decimal(req_line["OpenQuantity"]) == 0
                else "Partially Ordered"
            )
            req_line["LastUpdateDate"] = created
        conversion_to_status = (
            "Ordered"
            if all(Decimal(line["OpenQuantity"]) == 0 for line in req_lines)
            else "Partially Ordered"
        )
        require_lifecycle_transition(
            "requisitions",
            conversion_from_status,
            conversion_to_status,
            f"{number} requisition conversion",
        )
        req["Status"] = conversion_to_status
        req["LastUpdateDate"] = created
        po = {
            "POHeaderId": po_id,
            "OrderNumber": number,
            "Description": f"Purchase order for {req['RequisitionNumber']}",
            "SupplierId": supplier["SupplierId"],
            "SupplierName": supplier["Supplier"],
            "SupplierSiteId": site["SupplierSiteId"],
            "ProcurementBUId": bu["BusinessUnitId"],
            "ProcurementBU": bu["BusinessUnitName"],
            "ProcurementAgentId": agent["ProcurementAgentId"],
            "ProcurementAgent": agent["DisplayName"],
            "CurrencyCode": "USD",
            "Status": current_status,
            "DocumentStyle": "Standard Purchase Order",
            "TotalAmount": money(total),
            "TotalAmountMinor": minor(total),
            "OrderedQuantity": quantity(ordered_total),
            "ReceivedQuantity": quantity(0),
            "ReturnedQuantity": quantity(0),
            "OpenQuantity": quantity(ordered_total),
            "CreationDate": created,
            "SubmittedDate": submitted,
            "ApprovalDate": approved,
            "ClosedDate": None,
            "LastUpdateDate": approved or submitted or created,
        }
        records["purchaseOrders"].append(po)
        po_by_index.append(po)
        po_target_status[po_id] = target_status
        if close_date:
            planned_close_date[po_id] = close_date
        req_actor = next(
            item
            for item in records["procurementAgents"]
            if item["ProcurementAgentId"] == req["RequesterId"]
        )
        add_history(
            "Purchase Order",
            po_id,
            number,
            "Created",
            None,
            "Draft",
            req_actor,
            created,
        )
        if submitted:
            add_history(
                "Purchase Order",
                po_id,
                number,
                "Submitted",
                "Draft",
                "Pending Approval",
                agent,
                submitted,
            )
            approver = records["procurementAgents"][0]
            task_status = (
                "Assigned"
                if target_status == "Pending Approval"
                else "Canceled"
                if target_status == "Canceled"
                else "Approved"
            )
            completed = None if task_status == "Assigned" else approved or submitted
            add_approval(
                "Purchase Order",
                po_id,
                number,
                1,
                approver,
                task_status,
                submitted,
                completed,
                None if task_status == "Assigned" else "Synthetic fixture decision.",
            )
            if approved:
                add_history(
                    "Purchase Order",
                    po_id,
                    number,
                    "Approved",
                    "Pending Approval",
                    "Open",
                    approver,
                    approved,
                    "Approved under simulator policy.",
                )
            elif target_status == "Canceled":
                add_history(
                    "Purchase Order",
                    po_id,
                    number,
                    "Canceled",
                    "Pending Approval",
                    "Canceled",
                    agent,
                    submitted,
                    "Canceled fixture scenario.",
                )
        add_history(
            "Requisition",
            req["RequisitionHeaderId"],
            req["RequisitionNumber"],
            "Purchase order created",
            conversion_from_status,
            conversion_to_status,
            agent,
            created,
            number,
        )

    receipt_plans = [
        (2, 2),
        (3, 3),
        (4, 2),
        (5, 2),
        (6, 2),
        (7, 3),
        (8, 3),
        (8, 3),
        (10, 2),
        (11, 3),
    ]
    receipt_lines_by_po_line: dict[str, list[dict[str, Any]]] = defaultdict(list)
    receipt_lines_by_header: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for receipt_index, (po_index, line_count) in enumerate(receipt_plans):
        po = po_by_index[po_index]
        if po["Status"] != "Open":
            raise BuildError("receipt plan requires an Open purchase order")
        po_lines = po_lines_by_header[po["POHeaderId"]]
        number = f"RCV-MG-2026-{receipt_index + 1:04d}"
        receipt_id = rid("receipts", number)
        receipt_date = timestamp(days=-12 + receipt_index, hours=2)
        prior_po_status = po["Status"]
        receipt_line_values: list[dict[str, Any]] = []
        for line_index, po_line in enumerate(po_lines[:line_count]):
            ordered = Decimal(po_line["OrderedQuantity"])
            prior_received = Decimal(po_line["ReceivedQuantity"])
            if po_index in {8}:
                received = (
                    (ordered * Decimal("0.40")).quantize(Decimal("0.001"))
                    if receipt_index == 6
                    else ordered - prior_received
                )
            elif po_index == 11:
                received = ordered
            else:
                received = max(
                    Decimal("1.000"),
                    (ordered * Decimal("0.50")).quantize(Decimal("0.001")),
                )
            received = min(received, ordered - prior_received)
            line_id = rid("receiptLines", f"{number}-{line_index + 1}")
            schedule = schedule_by_line[po_line["POLineId"]]
            receipt_line = {
                "ReceiptLineId": line_id,
                "ReceiptHeaderId": receipt_id,
                "POHeaderId": po["POHeaderId"],
                "POLineId": po_line["POLineId"],
                "ScheduleId": schedule["ScheduleId"],
                "LineNumber": line_index + 1,
                "ItemNumber": po_line["ItemNumber"],
                "ReceivedQuantity": quantity(received),
                "ReturnedQuantity": quantity(0),
                "NetQuantity": quantity(received),
                "UOMCode": po_line["UOMCode"],
                "InventoryOrganizationId": schedule["InventoryOrganizationId"],
                "DeliverToLocationId": schedule["DeliverToLocationId"],
                "Status": "Received",
                "CreationDate": receipt_date,
                "LastUpdateDate": receipt_date,
            }
            records["receiptLines"].append(receipt_line)
            receipt_line_values.append(receipt_line)
            receipt_lines_by_header[receipt_id].append(receipt_line)
            receipt_lines_by_po_line[po_line["POLineId"]].append(receipt_line)
            po_line["ReceivedQuantity"] = quantity(prior_received + received)
            net_received = (
                Decimal(po_line["ReceivedQuantity"])
                - Decimal(po_line["ReturnedQuantity"])
            )
            po_line["NetReceivedQuantity"] = quantity(net_received)
            po_line["OpenQuantity"] = quantity(ordered - net_received)
            po_line["Status"] = purchase_order_child_status(
                po["Status"], Decimal(po_line["OpenQuantity"])
            )
            po_line["LastUpdateDate"] = receipt_date
            schedule["ReceivedQuantity"] = po_line["ReceivedQuantity"]
            schedule["ReturnedQuantity"] = po_line["ReturnedQuantity"]
            schedule["OpenQuantity"] = po_line["OpenQuantity"]
            schedule["Status"] = po_line["Status"]
            schedule["LastUpdateDate"] = receipt_date
        receipt = {
            "ReceiptHeaderId": receipt_id,
            "ReceiptNumber": number,
            "POHeaderId": po["POHeaderId"],
            "OrderNumber": po["OrderNumber"],
            "SupplierId": po["SupplierId"],
            "SupplierName": po["SupplierName"],
            "BusinessUnitId": po["ProcurementBUId"],
            "InventoryOrganizationId": receipt_line_values[0][
                "InventoryOrganizationId"
            ],
            "ReceiptDate": receipt_date,
            "PackingSlip": f"PS-{receipt_index + 1:05d}",
            "Status": "Received",
            "LineCount": len(receipt_line_values),
            "CreationDate": receipt_date,
            "LastUpdateDate": receipt_date,
        }
        records["receipts"].append(receipt)
        receiving_actor = records["procurementAgents"][3]
        add_history(
            "Receipt",
            receipt_id,
            number,
            "Received",
            None,
            "Received",
            receiving_actor,
            receipt_date,
        )
        received_total = sum(
            (Decimal(line["ReceivedQuantity"]) for line in po_lines), Decimal(0)
        )
        returned_total = sum(
            (Decimal(line["ReturnedQuantity"]) for line in po_lines), Decimal(0)
        )
        open_total = sum(
            (Decimal(line["OpenQuantity"]) for line in po_lines), Decimal(0)
        )
        po["ReceivedQuantity"] = quantity(received_total)
        po["ReturnedQuantity"] = quantity(returned_total)
        po["OpenQuantity"] = quantity(open_total)
        if open_total == 0:
            require_lifecycle_transition(
                "purchaseOrders",
                po["Status"],
                "Closed",
                f"{number} automatic PO close",
            )
            po["Status"] = "Closed"
            po["ClosedDate"] = receipt_date
        po["LastUpdateDate"] = receipt_date
        add_history(
            "Purchase Order",
            po["POHeaderId"],
            po["OrderNumber"],
            "Receipt created",
            prior_po_status,
            po["Status"],
            receiving_actor,
            receipt_date,
            number,
        )

        if receipt_index == 5:
            return_date = iso(
                datetime.fromisoformat(receipt_date.replace("Z", "+00:00"))
                + timedelta(hours=6)
            )
            returned_line = receipt_line_values[0]
            returned = (
                Decimal(returned_line["ReceivedQuantity"]) * Decimal("0.25")
            ).quantize(Decimal("0.001"))
            prior_receipt_status = receipt["Status"]
            prior_po_status = po["Status"]
            returned_line["ReturnedQuantity"] = quantity(returned)
            returned_line["NetQuantity"] = quantity(
                Decimal(returned_line["ReceivedQuantity"]) - returned
            )
            returned_line["Status"] = "Partially Returned"
            returned_line["LastUpdateDate"] = return_date
            po_line = next(
                line
                for line in po_lines
                if line["POLineId"] == returned_line["POLineId"]
            )
            po_line["ReturnedQuantity"] = quantity(
                Decimal(po_line["ReturnedQuantity"]) + returned
            )
            po_line["NetReceivedQuantity"] = quantity(
                Decimal(po_line["ReceivedQuantity"])
                - Decimal(po_line["ReturnedQuantity"])
            )
            po_line["OpenQuantity"] = quantity(
                Decimal(po_line["OrderedQuantity"])
                - Decimal(po_line["NetReceivedQuantity"])
            )
            if po["Status"] == "Closed":
                require_lifecycle_transition(
                    "purchaseOrders",
                    "Closed",
                    "Open",
                    f"{number} return reopening",
                )
                po["Status"] = "Open"
                po["ClosedDate"] = None
            po_line["Status"] = purchase_order_child_status(
                po["Status"], Decimal(po_line["OpenQuantity"])
            )
            po_line["LastUpdateDate"] = return_date
            schedule = schedule_by_line[po_line["POLineId"]]
            schedule["ReturnedQuantity"] = po_line["ReturnedQuantity"]
            schedule["OpenQuantity"] = po_line["OpenQuantity"]
            schedule["Status"] = po_line["Status"]
            schedule["LastUpdateDate"] = return_date
            receipt["Status"] = "Partially Returned"
            receipt["LastUpdateDate"] = return_date
            po["ReturnedQuantity"] = quantity(
                sum(
                    (Decimal(line["ReturnedQuantity"]) for line in po_lines),
                    Decimal(0),
                )
            )
            po["OpenQuantity"] = quantity(
                sum(
                    (Decimal(line["OpenQuantity"]) for line in po_lines),
                    Decimal(0),
                )
            )
            po["LastUpdateDate"] = return_date
            require_lifecycle_transition(
                "receipts",
                prior_receipt_status,
                receipt["Status"],
                f"{number} seeded return",
            )
            add_history(
                "Receipt",
                receipt_id,
                number,
                "Returned",
                prior_receipt_status,
                receipt["Status"],
                receiving_actor,
                return_date,
                "Quality inspection return; bearing seal damage.",
            )
            add_history(
                "Purchase Order",
                po["POHeaderId"],
                po["OrderNumber"],
                "Receipt returned",
                prior_po_status,
                po["Status"],
                receiving_actor,
                return_date,
                number,
            )

    for po in records["purchaseOrders"]:
        po_lines = po_lines_by_header[po["POHeaderId"]]
        received_total = sum(
            (Decimal(line["ReceivedQuantity"]) for line in po_lines), Decimal(0)
        )
        returned_total = sum(
            (Decimal(line["ReturnedQuantity"]) for line in po_lines), Decimal(0)
        )
        open_total = sum(
            (Decimal(line["OpenQuantity"]) for line in po_lines), Decimal(0)
        )
        po["ReceivedQuantity"] = quantity(received_total)
        po["ReturnedQuantity"] = quantity(returned_total)
        po["OpenQuantity"] = quantity(open_total)
        target_status = po_target_status[po["POHeaderId"]]
        if target_status == "Closed for Receiving":
            close_date = planned_close_date[po["POHeaderId"]]
            prior_status = po["Status"]
            require_lifecycle_transition(
                "purchaseOrders",
                prior_status,
                target_status,
                f"{po['OrderNumber']} manual close",
            )
            po["Status"] = target_status
            po["ClosedDate"] = close_date
            po["LastUpdateDate"] = max(po["LastUpdateDate"], close_date)
            actor = next(
                item
                for item in records["procurementAgents"]
                if item["ProcurementAgentId"] == po["ProcurementAgentId"]
            )
            add_history(
                "Purchase Order",
                po["POHeaderId"],
                po["OrderNumber"],
                "Closed",
                prior_status,
                target_status,
                actor,
                close_date,
                "Closed for receiving fixture scenario.",
            )
        elif po["Status"] != target_status:
            raise BuildError(
                f"{po['OrderNumber']} ended {po['Status']!r}, expected "
                f"{target_status!r}"
            )
        for po_line in po_lines:
            schedule = schedule_by_line[po_line["POLineId"]]
            child_status = purchase_order_child_status(
                po["Status"], Decimal(po_line["OpenQuantity"])
            )
            po_line["Status"] = child_status
            schedule["Status"] = child_status
            if po["Status"] == "Closed for Receiving":
                po_line["LastUpdateDate"] = po["LastUpdateDate"]
                schedule["LastUpdateDate"] = po["LastUpdateDate"]
            records["receivingReceiptRequests"].append(
                {
                    "ReceiptRequestId": rid(
                        "receivingReceiptRequests", schedule["ScheduleId"]
                    ),
                    "POHeaderId": po["POHeaderId"],
                    "OrderNumber": po["OrderNumber"],
                    "POLineId": po_line["POLineId"],
                    "ScheduleId": schedule["ScheduleId"],
                    "ItemNumber": po_line["ItemNumber"],
                    "SupplierId": po["SupplierId"],
                    "SupplierName": po["SupplierName"],
                    "InventoryOrganizationId": schedule[
                        "InventoryOrganizationId"
                    ],
                    "DeliverToLocationId": schedule["DeliverToLocationId"],
                    "RequestedQuantity": po_line["OrderedQuantity"],
                    "ReceivedQuantity": po_line["NetReceivedQuantity"],
                    "OpenQuantity": po_line["OpenQuantity"],
                    "UOMCode": po_line["UOMCode"],
                    "NeedByDate": schedule["NeedByDate"],
                    "Status": receipt_request_status(
                        po["Status"], Decimal(po_line["OpenQuantity"])
                    ),
                    "CreationDate": schedule["CreationDate"],
                    "LastUpdateDate": max(
                        schedule["LastUpdateDate"], po["LastUpdateDate"]
                    ),
                }
            )

    invoice_plans = [
        (2, 2),
        (4, 2),
        (5, 2),
        (6, 2),
        (3, 3),
        (7, 3),
        (8, 3),
        (11, 3),
    ]
    invoice_statuses = [
        "Unvalidated",
        "Validated",
        "Validated",
        "On Hold",
        "Paid",
        "Paid",
        "Paid",
        "Validated",
    ]
    allocated_invoice_quantity: defaultdict[str, Decimal] = defaultdict(Decimal)
    for invoice_index, ((po_index, line_count), status) in enumerate(
        zip(invoice_plans, invoice_statuses)
    ):
        po = po_by_index[po_index]
        eligible_lines = [
            line
            for line in po_lines_by_header[po["POHeaderId"]]
            if Decimal(line["NetReceivedQuantity"]) > 0
        ][:line_count]
        if len(eligible_lines) != line_count:
            raise BuildError("invoice plan does not resolve to received PO lines")
        number = f"INV-{source['suppliers'][po_index % 12]['number'][-5:]}-{invoice_index + 1:04d}"
        invoice_id = rid("supplierInvoices", number)
        created = timestamp(days=-7 + invoice_index)
        total = Decimal("0")
        invoice_line_number = 0
        for po_line in eligible_lines:
            remaining = Decimal(po_line["NetReceivedQuantity"])
            receipt_candidates = sorted(
                receipt_lines_by_po_line[po_line["POLineId"]],
                key=lambda line: (line["CreationDate"], line["ReceiptLineId"]),
            )
            for receipt_line in receipt_candidates:
                available = (
                    Decimal(receipt_line["NetQuantity"])
                    - allocated_invoice_quantity[receipt_line["ReceiptLineId"]]
                )
                allocated = min(remaining, available)
                if allocated <= 0:
                    continue
                invoice_line_number += 1
                amount = allocated * Decimal(po_line["UnitPrice"])
                total += amount
                records["supplierInvoiceLines"].append(
                    {
                        "InvoiceLineId": rid(
                            "supplierInvoiceLines",
                            f"{number}-{invoice_line_number}",
                        ),
                        "InvoiceId": invoice_id,
                        "POHeaderId": po["POHeaderId"],
                        "POLineId": po_line["POLineId"],
                        "ReceiptLineId": receipt_line["ReceiptLineId"],
                        "LineNumber": invoice_line_number,
                        "ItemNumber": po_line["ItemNumber"],
                        "Quantity": quantity(allocated),
                        "UOMCode": po_line["UOMCode"],
                        "UnitPrice": po_line["UnitPrice"],
                        "LineAmount": money(amount),
                        "LineAmountMinor": minor(amount),
                        "MatchStatus": (
                            "Unmatched"
                            if status == "Unvalidated"
                            else "On Hold"
                            if status == "On Hold"
                            else "Matched"
                        ),
                    }
                )
                allocated_invoice_quantity[receipt_line["ReceiptLineId"]] += allocated
                remaining -= allocated
                if remaining == 0:
                    break
            if remaining != 0:
                raise BuildError(
                    "invoice plan exceeds receipt-line net quantity allocation"
                )
        paid = total if status == "Paid" else Decimal(0)
        payment_date = (
            timestamp(days=-6 + invoice_index) if status == "Paid" else None
        )
        records["supplierInvoices"].append(
            {
                "InvoiceId": invoice_id,
                "InvoiceNumber": number,
                "POHeaderId": po["POHeaderId"],
                "OrderNumber": po["OrderNumber"],
                "SupplierId": po["SupplierId"],
                "SupplierName": po["SupplierName"],
                "SupplierSiteId": po["SupplierSiteId"],
                "BusinessUnitId": po["ProcurementBUId"],
                "CurrencyCode": po["CurrencyCode"],
                "InvoiceDate": created,
                "AccountingDate": created,
                "Status": status,
                "InvoiceAmount": money(total),
                "InvoiceAmountMinor": minor(total),
                "PaidAmount": money(paid),
                "PaidAmountMinor": minor(paid),
                "PaymentDate": payment_date,
                "CreationDate": created,
                "LastUpdateDate": payment_date or created,
            }
        )

    counters = {
        "requisitions": 19,
        "purchaseOrders": 13,
        "receipts": 11,
        "suppliers": 13,
        "supplierSites": 21,
        "history": len(records["documentHistory"]) + 1,
        "approvalTasks": len(records["approvalTasks"]) + 1,
    }
    return records, counters


def validate_field(value: Any, definition: dict[str, Any], path: str) -> None:
    if value is None:
        if definition["nullable"]:
            return
        raise BuildError(f"{path} may not be null")
    kind = definition["type"]
    if kind in {"string", "id", "datetime", "decimal"} and not isinstance(value, str):
        raise BuildError(f"{path} must be a string-backed {kind}")
    if kind == "integer" and type(value) is not int:
        raise BuildError(f"{path} must be an integer")
    if kind == "boolean" and type(value) is not bool:
        raise BuildError(f"{path} must be a boolean")
    if kind == "id" and not UUID_PATTERN.fullmatch(value):
        raise BuildError(f"{path} must be a UUIDv5 identifier")
    if kind == "datetime" and not UTC_PATTERN.fullmatch(value):
        raise BuildError(f"{path} must be canonical UTC")
    if kind == "decimal":
        scale = definition["scale"]
        if not DECIMAL_PATTERN.fullmatch(value) or len(value.rsplit(".", 1)[1]) != scale:
            raise BuildError(f"{path} must be a scale-{scale} decimal string")
        if Decimal(value) < 0:
            raise BuildError(f"{path} must be nonnegative")
    if "values" in definition and value not in definition["values"]:
        raise BuildError(f"{path} is not a declared status value")


def validate_seed_lifecycles(
    records: dict[str, list[dict[str, Any]]]
) -> None:
    """Validate every generated document lifecycle and derived child state."""

    histories: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for history in records["documentHistory"]:
        histories[history["DocumentId"]].append(history)
    approvals: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for task in records["approvalTasks"]:
        approvals[task["DocumentId"]].append(task)

    document_sets = [
        ("requisitions", "RequisitionHeaderId", "requisitions"),
        ("purchaseOrders", "POHeaderId", "purchaseOrders"),
        ("receipts", "ReceiptHeaderId", "receipts"),
    ]
    for resource_name, key, lifecycle in document_sets:
        for document in records[resource_name]:
            document_history = sorted(
                histories[document[key]], key=lambda item: item["Sequence"]
            )
            if not document_history:
                raise BuildError(f"{resource_name} document has no history")
            if [item["Sequence"] for item in document_history] != list(
                range(1, len(document_history) + 1)
            ):
                raise BuildError(f"{resource_name} history sequence is not contiguous")
            prior_status: str | None = None
            prior_date: str | None = None
            for event in document_history:
                if event["FromStatus"] != prior_status:
                    raise BuildError(
                        f"{resource_name} history does not capture its actual prior status"
                    )
                if prior_date and event["ActionDate"] < prior_date:
                    raise BuildError(f"{resource_name} history is not chronological")
                if prior_status is not None:
                    require_lifecycle_transition(
                        lifecycle,
                        prior_status,
                        event["ToStatus"],
                        f"{resource_name} history",
                    )
                prior_status = event["ToStatus"]
                prior_date = event["ActionDate"]
            if prior_status != document["Status"]:
                raise BuildError(
                    f"{resource_name} final history status differs from its document"
                )
            event_dates = [item["ActionDate"] for item in document_history]
            for task in approvals[document[key]]:
                event_dates.append(task["AssignedDate"])
                if task["CompletedDate"]:
                    event_dates.append(task["CompletedDate"])
            if document["LastUpdateDate"] < max(event_dates):
                raise BuildError(
                    f"{resource_name}.LastUpdateDate precedes a lifecycle event"
                )

    requisition_lines: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for line in records["requisitionLines"]:
        requisition_lines[line["RequisitionHeaderId"]].append(line)
        expected_open = Decimal(line["Quantity"]) - Decimal(line["OrderedQuantity"])
        if Decimal(line["OpenQuantity"]) != expected_open:
            raise BuildError("requisition line open quantity is inconsistent")
    for header in records["requisitions"]:
        lines = requisition_lines[header["RequisitionHeaderId"]]
        if header["Status"] in {"Partially Ordered", "Ordered"}:
            expected_header = (
                "Ordered"
                if all(Decimal(line["OpenQuantity"]) == 0 for line in lines)
                else "Partially Ordered"
            )
            if header["Status"] != expected_header:
                raise BuildError("converted requisition header status is inconsistent")
        for line in lines:
            expected_line = requisition_line_status(
                header["Status"], Decimal(line["OpenQuantity"])
            )
            if line["Status"] != expected_line:
                raise BuildError("requisition parent/line statuses are inconsistent")
            related_events = histories[header["RequisitionHeaderId"]]
            if related_events and line["LastUpdateDate"] < max(
                item["ActionDate"] for item in related_events
            ):
                raise BuildError(
                    "requisition line LastUpdateDate precedes a conversion event"
                )

    schedules_by_line = {
        item["POLineId"]: item for item in records["purchaseOrderSchedules"]
    }
    requests_by_schedule = {
        item["ScheduleId"]: item for item in records["receivingReceiptRequests"]
    }
    po_lines: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for line in records["purchaseOrderLines"]:
        po_lines[line["POHeaderId"]].append(line)
    for header in records["purchaseOrders"]:
        header_events = histories[header["POHeaderId"]]
        tasks = approvals[header["POHeaderId"]]
        if header["Status"] == "Draft" and tasks:
            raise BuildError("Draft PO unexpectedly has approval tasks")
        if header["Status"] == "Pending Approval" and (
            len(tasks) != 1 or tasks[0]["Status"] != "Assigned"
        ):
            raise BuildError("Pending PO approval task is inconsistent")
        if header["Status"] == "Canceled" and (
            len(tasks) != 1 or tasks[0]["Status"] != "Canceled"
        ):
            raise BuildError("Canceled PO approval task is inconsistent")
        if header["Status"] in {"Open", "Closed", "Closed for Receiving"} and (
            len(tasks) != 1 or tasks[0]["Status"] != "Approved"
        ):
            raise BuildError("Approved PO task is inconsistent")
        for line in po_lines[header["POHeaderId"]]:
            open_quantity = Decimal(line["OpenQuantity"])
            expected_status = purchase_order_child_status(
                header["Status"], open_quantity
            )
            schedule = schedules_by_line[line["POLineId"]]
            request = requests_by_schedule[schedule["ScheduleId"]]
            if line["Status"] != expected_status or schedule["Status"] != expected_status:
                raise BuildError("PO parent/line/schedule statuses are inconsistent")
            if request["Status"] != receipt_request_status(
                header["Status"], open_quantity
            ):
                raise BuildError("receipt request status is inconsistent with its PO")
            latest_lineage = max(
                [
                    line["CreationDate"],
                    schedule["CreationDate"],
                    *[
                        receipt_line["LastUpdateDate"]
                        for receipt_line in records["receiptLines"]
                        if receipt_line["POLineId"] == line["POLineId"]
                    ],
                    *[
                        event["ActionDate"]
                        for event in header_events
                        if event["Action"] == "Closed"
                    ],
                ]
            )
            if (
                line["LastUpdateDate"] < latest_lineage
                or schedule["LastUpdateDate"] < latest_lineage
                or request["LastUpdateDate"] < latest_lineage
            ):
                raise BuildError(
                    "PO child LastUpdateDate precedes receipt/return lineage"
                )
    receipt_lines: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for line in records["receiptLines"]:
        receipt_lines[line["ReceiptHeaderId"]].append(line)
        expected_net = Decimal(line["ReceivedQuantity"]) - Decimal(
            line["ReturnedQuantity"]
        )
        expected_status = (
            "Received"
            if Decimal(line["ReturnedQuantity"]) == 0
            else "Returned"
            if expected_net == 0
            else "Partially Returned"
        )
        if Decimal(line["NetQuantity"]) != expected_net or line["Status"] != expected_status:
            raise BuildError("receipt line net quantity or status is inconsistent")
        if line["LastUpdateDate"] < line["CreationDate"]:
            raise BuildError("receipt line update precedes creation")
    for receipt in records["receipts"]:
        lines = receipt_lines[receipt["ReceiptHeaderId"]]
        expected_status = (
            "Received"
            if all(Decimal(line["ReturnedQuantity"]) == 0 for line in lines)
            else "Returned"
            if all(Decimal(line["NetQuantity"]) == 0 for line in lines)
            else "Partially Returned"
        )
        if receipt["Status"] != expected_status:
            raise BuildError("receipt parent/line statuses are inconsistent")
        if receipt["CreationDate"] != receipt["ReceiptDate"]:
            raise BuildError("receipt creation and receipt date differ")
        if receipt["LastUpdateDate"] < max(
            line["LastUpdateDate"] for line in lines
        ):
            raise BuildError("receipt header update precedes a line update")
        returned_events = [
            event
            for event in histories[receipt["ReceiptHeaderId"]]
            if event["Action"] == "Returned"
        ]
        for event in returned_events:
            if (
                event["ActionDate"] <= receipt["CreationDate"]
                or not event["ActorId"]
                or not event["Comment"]
            ):
                raise BuildError(
                    "receipt return must be a later reasoned action with an actor"
                )


def validate_records(records: dict[str, list[dict[str, Any]]]) -> None:
    assert_json(records)
    if set(records) != set(SCHEMA["resources"]):
        raise BuildError("generated resources do not match the schema")
    ids: dict[str, set[str]] = {}
    for resource_name, definition in SCHEMA["resources"].items():
        key = definition["key"]
        resource_records = records[resource_name]
        seen: set[str] = set()
        for index, record_value in enumerate(resource_records):
            if set(record_value) != set(definition["fields"]):
                missing = set(definition["fields"]) - set(record_value)
                extra = set(record_value) - set(definition["fields"])
                raise BuildError(
                    f"{resource_name}[{index}] field mismatch; missing={missing}, extra={extra}"
                )
            for field_name, field_definition in definition["fields"].items():
                validate_field(
                    record_value[field_name],
                    field_definition,
                    f"{resource_name}[{index}].{field_name}",
                )
            identifier = record_value[key]
            if identifier in seen:
                raise BuildError(f"{resource_name} contains a duplicate key")
            seen.add(identifier)
        ids[resource_name] = seen

    expected_counts = {
        "suppliers": 12,
        "supplierSites": 20,
        "procurementAgents": 5,
        "businessUnits": 3,
        "inventoryOrganizations": 4,
        "deliverToLocations": 10,
        "requisitions": 18,
        "requisitionLines": 45,
        "purchaseOrders": 12,
        "purchaseOrderLines": 32,
        "purchaseOrderSchedules": 32,
        "purchaseOrderDistributions": 32,
        "receivingReceiptRequests": 32,
        "receipts": 10,
        "supplierInvoiceLines": 23,
        "supplierInvoices": 8,
    }
    for resource_name, expected in expected_counts.items():
        actual = len(records[resource_name])
        if actual != expected:
            raise BuildError(f"{resource_name} expected {expected}, found {actual}")
    if not 24 <= len(records["receiptLines"]) <= 26:
        raise BuildError("receiptLines must remain approximately 24 records")

    def require_lookup(
        source_resource: str,
        field_name: str,
        target_resource: str,
    ) -> None:
        for record_value in records[source_resource]:
            if record_value[field_name] not in ids[target_resource]:
                raise BuildError(
                    f"{source_resource}.{field_name} does not resolve to {target_resource}"
                )

    lookups = [
        ("supplierSites", "SupplierId", "suppliers"),
        ("supplierSites", "ProcurementBUId", "businessUnits"),
        ("procurementAgents", "BusinessUnitId", "businessUnits"),
        ("inventoryOrganizations", "BusinessUnitId", "businessUnits"),
        (
            "deliverToLocations",
            "InventoryOrganizationId",
            "inventoryOrganizations",
        ),
        ("requisitions", "BusinessUnitId", "businessUnits"),
        ("requisitions", "RequesterId", "procurementAgents"),
        ("requisitionLines", "RequisitionHeaderId", "requisitions"),
        ("requisitionLines", "SupplierId", "suppliers"),
        ("requisitionLines", "SupplierSiteId", "supplierSites"),
        ("requisitionLines", "DeliverToLocationId", "deliverToLocations"),
        ("purchaseOrders", "SupplierId", "suppliers"),
        ("purchaseOrders", "SupplierSiteId", "supplierSites"),
        ("purchaseOrders", "ProcurementBUId", "businessUnits"),
        ("purchaseOrders", "ProcurementAgentId", "procurementAgents"),
        ("purchaseOrderLines", "POHeaderId", "purchaseOrders"),
        ("purchaseOrderLines", "RequisitionHeaderId", "requisitions"),
        ("purchaseOrderLines", "RequisitionLineId", "requisitionLines"),
        ("purchaseOrderSchedules", "POHeaderId", "purchaseOrders"),
        ("purchaseOrderSchedules", "POLineId", "purchaseOrderLines"),
        (
            "purchaseOrderSchedules",
            "DeliverToLocationId",
            "deliverToLocations",
        ),
        (
            "purchaseOrderSchedules",
            "InventoryOrganizationId",
            "inventoryOrganizations",
        ),
        ("purchaseOrderDistributions", "POHeaderId", "purchaseOrders"),
        ("purchaseOrderDistributions", "POLineId", "purchaseOrderLines"),
        (
            "purchaseOrderDistributions",
            "ScheduleId",
            "purchaseOrderSchedules",
        ),
        ("receivingReceiptRequests", "POHeaderId", "purchaseOrders"),
        ("receivingReceiptRequests", "POLineId", "purchaseOrderLines"),
        (
            "receivingReceiptRequests",
            "ScheduleId",
            "purchaseOrderSchedules",
        ),
        ("receipts", "POHeaderId", "purchaseOrders"),
        ("receiptLines", "ReceiptHeaderId", "receipts"),
        ("receiptLines", "POHeaderId", "purchaseOrders"),
        ("receiptLines", "POLineId", "purchaseOrderLines"),
        ("receiptLines", "ScheduleId", "purchaseOrderSchedules"),
        ("supplierInvoices", "POHeaderId", "purchaseOrders"),
        ("supplierInvoiceLines", "InvoiceId", "supplierInvoices"),
        ("supplierInvoiceLines", "POHeaderId", "purchaseOrders"),
        ("supplierInvoiceLines", "POLineId", "purchaseOrderLines"),
        ("supplierInvoiceLines", "ReceiptLineId", "receiptLines"),
        ("approvalTasks", "AssigneeId", "procurementAgents"),
    ]
    for relation in lookups:
        require_lookup(*relation)
    supplier_currency = {
        supplier["SupplierId"]: supplier["CurrencyCode"]
        for supplier in records["suppliers"]
    }
    if any(
        site["CurrencyCode"] != supplier_currency[site["SupplierId"]]
        for site in records["supplierSites"]
    ):
        raise BuildError("supplier site currency differs from its supplier")

    by_parent: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for line in records["requisitionLines"]:
        by_parent[("requisition", line["RequisitionHeaderId"])].append(line)
    for header in records["requisitions"]:
        lines = by_parent[("requisition", header["RequisitionHeaderId"])]
        requester = next(
            item
            for item in records["procurementAgents"]
            if item["ProcurementAgentId"] == header["RequesterId"]
        )
        if requester["BusinessUnitId"] != header["BusinessUnitId"]:
            raise BuildError("requisition requester business unit is inconsistent")
        total = sum((Decimal(line["LineAmount"]) for line in lines), Decimal(0))
        if money(total) != header["TotalAmount"] or minor(total) != header["TotalAmountMinor"]:
            raise BuildError("requisition total does not equal its lines")
        for line in lines:
            if Decimal(line["OrderedQuantity"]) > Decimal(line["Quantity"]):
                raise BuildError("a requisition line is overordered")
            site = next(
                item
                for item in records["supplierSites"]
                if item["SupplierSiteId"] == line["SupplierSiteId"]
            )
            if (
                site["SupplierId"] != line["SupplierId"]
                or site["ProcurementBUId"] != header["BusinessUnitId"]
                or site["CurrencyCode"] != header["CurrencyCode"]
            ):
                raise BuildError("requisition supplier/site/business unit/currency is inconsistent")
            location = next(
                item
                for item in records["deliverToLocations"]
                if item["DeliverToLocationId"] == line["DeliverToLocationId"]
            )
            organization = next(
                item
                for item in records["inventoryOrganizations"]
                if item["InventoryOrganizationId"]
                == location["InventoryOrganizationId"]
            )
            if organization["BusinessUnitId"] != header["BusinessUnitId"]:
                raise BuildError("requisition deliver-to organization BU is inconsistent")

    po_lines_by_id = {
        line["POLineId"]: line for line in records["purchaseOrderLines"]
    }
    schedules_by_id = {
        schedule["ScheduleId"]: schedule
        for schedule in records["purchaseOrderSchedules"]
    }
    req_lines_by_id = {
        line["RequisitionLineId"]: line for line in records["requisitionLines"]
    }
    po_lines_by_header: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for line in records["purchaseOrderLines"]:
        po_lines_by_header[line["POHeaderId"]].append(line)
        req_line = req_lines_by_id[line["RequisitionLineId"]]
        if (
            line["UOMCode"] != req_line["UOMCode"]
            or line["UnitPrice"] != req_line["UnitPrice"]
        ):
            raise BuildError("PO and requisition line currency/UOM snapshot differs")
        net = Decimal(line["ReceivedQuantity"]) - Decimal(line["ReturnedQuantity"])
        if net != Decimal(line["NetReceivedQuantity"]):
            raise BuildError("PO line net received quantity is inconsistent")
        if Decimal(line["OpenQuantity"]) != Decimal(line["OrderedQuantity"]) - net:
            raise BuildError("PO line open quantity is inconsistent")
        if (
            Decimal(line["ReturnedQuantity"]) > Decimal(line["ReceivedQuantity"])
            or net > Decimal(line["OrderedQuantity"])
        ):
            raise BuildError("PO line has an overreceipt or overreturn")
    for schedule in records["purchaseOrderSchedules"]:
        line = po_lines_by_id[schedule["POLineId"]]
        if (
            schedule["POHeaderId"] != line["POHeaderId"]
            or schedule["Quantity"] != line["OrderedQuantity"]
            or schedule["ReceivedQuantity"] != line["ReceivedQuantity"]
            or schedule["ReturnedQuantity"] != line["ReturnedQuantity"]
            or schedule["OpenQuantity"] != line["OpenQuantity"]
        ):
            raise BuildError("PO schedule ancestry or quantities are inconsistent")
    for distribution in records["purchaseOrderDistributions"]:
        schedule = schedules_by_id[distribution["ScheduleId"]]
        line = po_lines_by_id[distribution["POLineId"]]
        if (
            distribution["POLineId"] != schedule["POLineId"]
            or distribution["POHeaderId"] != schedule["POHeaderId"]
            or line["POHeaderId"] != schedule["POHeaderId"]
        ):
            raise BuildError("PO distribution ancestry is inconsistent")
    for header in records["purchaseOrders"]:
        lines = po_lines_by_header[header["POHeaderId"]]
        agent = next(
            item
            for item in records["procurementAgents"]
            if item["ProcurementAgentId"] == header["ProcurementAgentId"]
        )
        if agent["BusinessUnitId"] != header["ProcurementBUId"]:
            raise BuildError("purchase order agent business unit is inconsistent")
        total = sum((Decimal(line["LineAmount"]) for line in lines), Decimal(0))
        if money(total) != header["TotalAmount"] or minor(total) != header["TotalAmountMinor"]:
            raise BuildError("purchase order total does not equal its lines")
        for amount_field, line_field in [
            ("OrderedQuantity", "OrderedQuantity"),
            ("ReceivedQuantity", "ReceivedQuantity"),
            ("ReturnedQuantity", "ReturnedQuantity"),
            ("OpenQuantity", "OpenQuantity"),
        ]:
            derived = sum((Decimal(line[line_field]) for line in lines), Decimal(0))
            if quantity(derived) != header[amount_field]:
                raise BuildError(f"purchase order {amount_field} is inconsistent")
        supplier_sites = {
            line["SupplierSiteId"]
            for line in records["requisitionLines"]
            if line["RequisitionLineId"]
            in {po_line["RequisitionLineId"] for po_line in lines}
        }
        if supplier_sites != {header["SupplierSiteId"]}:
            raise BuildError("PO supplier site does not match requisition lineage")

    receipt_aggregates: defaultdict[str, tuple[Decimal, Decimal]] = defaultdict(
        lambda: (Decimal(0), Decimal(0))
    )
    for line in records["receiptLines"]:
        received, returned = receipt_aggregates[line["POLineId"]]
        receipt_aggregates[line["POLineId"]] = (
            received + Decimal(line["ReceivedQuantity"]),
            returned + Decimal(line["ReturnedQuantity"]),
        )
        if Decimal(line["ReturnedQuantity"]) > Decimal(line["ReceivedQuantity"]):
            raise BuildError("receipt line is overreturned")
    for receipt in records["receipts"]:
        lines = [
            line
            for line in records["receiptLines"]
            if line["ReceiptHeaderId"] == receipt["ReceiptHeaderId"]
        ]
        if (
            len(lines) != receipt["LineCount"]
            or {line["InventoryOrganizationId"] for line in lines}
            != {receipt["InventoryOrganizationId"]}
        ):
            raise BuildError("receipt header line count or inventory organization is inconsistent")
        po = next(
            header
            for header in records["purchaseOrders"]
            if header["POHeaderId"] == receipt["POHeaderId"]
        )
        if (
            receipt["SupplierId"] != po["SupplierId"]
            or receipt["BusinessUnitId"] != po["ProcurementBUId"]
        ):
            raise BuildError("receipt supplier or business unit differs from its PO")
    for line_id, line in po_lines_by_id.items():
        received, returned = receipt_aggregates[line_id]
        if (
            quantity(received) != line["ReceivedQuantity"]
            or quantity(returned) != line["ReturnedQuantity"]
        ):
            raise BuildError("receipt lineage does not equal PO received quantities")

    invoice_lines_by_header: dict[str, list[dict[str, Any]]] = defaultdict(list)
    invoiced_by_po_line: defaultdict[str, Decimal] = defaultdict(Decimal)
    invoiced_by_receipt_line: defaultdict[str, Decimal] = defaultdict(Decimal)
    receipt_lines_by_id = {
        line["ReceiptLineId"]: line for line in records["receiptLines"]
    }
    for line in records["supplierInvoiceLines"]:
        invoice_lines_by_header[line["InvoiceId"]].append(line)
        invoiced_by_po_line[line["POLineId"]] += Decimal(line["Quantity"])
        invoiced_by_receipt_line[line["ReceiptLineId"]] += Decimal(line["Quantity"])
        receipt_line = receipt_lines_by_id[line["ReceiptLineId"]]
        po_line = po_lines_by_id[line["POLineId"]]
        if (
            receipt_line["POLineId"] != line["POLineId"]
            or receipt_line["POHeaderId"] != line["POHeaderId"]
            or line["UOMCode"] != receipt_line["UOMCode"]
            or line["UnitPrice"] != po_line["UnitPrice"]
        ):
            raise BuildError("invoice line receipt/PO lineage is inconsistent")
        expected = Decimal(line["Quantity"]) * Decimal(line["UnitPrice"])
        if money(expected) != line["LineAmount"] or minor(expected) != line["LineAmountMinor"]:
            raise BuildError("invoice line amount is inconsistent")
    for line_id, invoiced in invoiced_by_po_line.items():
        if invoiced > Decimal(po_lines_by_id[line_id]["NetReceivedQuantity"]):
            raise BuildError("invoice quantity exceeds net received quantity")
    for line_id, invoiced in invoiced_by_receipt_line.items():
        if invoiced > Decimal(receipt_lines_by_id[line_id]["NetQuantity"]):
            raise BuildError("invoice quantity exceeds its receipt line net quantity")
    for invoice in records["supplierInvoices"]:
        lines = invoice_lines_by_header[invoice["InvoiceId"]]
        total = sum((Decimal(line["LineAmount"]) for line in lines), Decimal(0))
        if (
            money(total) != invoice["InvoiceAmount"]
            or minor(total) != invoice["InvoiceAmountMinor"]
        ):
            raise BuildError("invoice total does not equal its lines")
        po = next(
            header
            for header in records["purchaseOrders"]
            if header["POHeaderId"] == invoice["POHeaderId"]
        )
        if (
            any(line["POHeaderId"] != invoice["POHeaderId"] for line in lines)
            or any(
                po_lines_by_id[line["POLineId"]]["POHeaderId"]
                != invoice["POHeaderId"]
                for line in lines
            )
            or invoice["SupplierId"] != po["SupplierId"]
            or invoice["SupplierSiteId"] != po["SupplierSiteId"]
            or invoice["CurrencyCode"] != po["CurrencyCode"]
        ):
            raise BuildError("invoice supplier/site/currency lineage is inconsistent")

    approval_by_document: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for task in records["approvalTasks"]:
        approval_by_document[task["DocumentId"]].append(task)
    for requisition in records["requisitions"]:
        tasks = sorted(
            approval_by_document[requisition["RequisitionHeaderId"]],
            key=lambda item: item["TaskOrder"],
        )
        if requisition["Status"] == "Draft" and tasks:
            raise BuildError("draft requisition unexpectedly has approval tasks")
        if requisition["Status"] == "Pending Approval":
            if len(tasks) != 1 or tasks[0]["Status"] != "Assigned":
                raise BuildError("pending requisition must have one assigned task")
        if requisition["Status"] in {"Approved", "Partially Ordered", "Ordered"}:
            expected_steps = (
                2
                if requisition["TotalAmountMinor"]
                > SCHEMA["approvalPolicy"]["highValueThresholdMinor"]
                else 1
            )
            if len(tasks) != expected_steps or any(
                task["Status"] != "Approved" for task in tasks
            ):
                raise BuildError("approved requisition tasks violate approval policy")
        if requisition["Status"] == "Rejected" and (
            len(tasks) != 1 or tasks[0]["Status"] != "Rejected"
        ):
            raise BuildError("rejected requisition task is inconsistent")
        if requisition["Status"] == "Withdrawn" and (
            len(tasks) != 1 or tasks[0]["Status"] != "Canceled"
        ):
            raise BuildError("withdrawn requisition task is inconsistent")

    validate_seed_lifecycles(records)


def self_link(
    resource_name: str, identifier: str, route: str | None = None
) -> list[dict[str, str]]:
    item_route = route or f"{API_PREFIX}/{resource_name}"
    return [
        {
            "rel": "self",
            "href": f"{HOST}{item_route}/{identifier}",
            "name": resource_name,
            "kind": "item",
        }
    ]


def collection_envelope(
    resource_name: str,
    records: list[dict[str, Any]],
    *,
    route: str | None = None,
) -> dict[str, Any]:
    definition = SCHEMA["resources"][resource_name]
    key = definition["key"]
    route_value = route or f"{API_PREFIX}/{resource_name}"
    items = []
    for record_value in sorted(records, key=lambda item: item[key]):
        projected = deepcopy(record_value)
        projected["links"] = self_link(
            resource_name, record_value[key], route_value
        )
        items.append(projected)
    return {
        "items": items,
        "count": len(items),
        "hasMore": False,
        "limit": len(items),
        "offset": 0,
        "links": [
            {
                "rel": "self",
                "href": f"{HOST}{route_value}",
                "name": resource_name,
                "kind": "collection",
            }
        ],
    }


def generate_outputs(
    source: dict[str, Any],
    records: dict[str, list[dict[str, Any]]],
    counters: dict[str, int],
) -> dict[str, bytes]:
    schema = deepcopy(SCHEMA)
    for resource_name, definition in schema["resources"].items():
        definition["expectedCount"] = len(records[resource_name])
    seed = {
        "seedVersion": "1.0.0",
        "profile": source["profile"],
        "epoch": source["epoch"],
        "namespace": source["namespace"],
        "tenant": source["tenant"],
        "apiVersion": API_VERSION,
        "resources": records,
        "counters": counters,
    }
    outputs: dict[str, bytes] = {}

    def add_json(path: str, value: Any) -> None:
        outputs[path] = canonical_json(value).encode("utf-8")

    add_json("data/schema.json", schema)
    add_json("data/seed.json", seed)
    add_json("site/data/schema.json", schema)
    add_json("site/data/seed.json", seed)
    schema_module = (
        "/* Generated by build.py; do not edit. */\n"
        "function deepFreeze(value) {\n"
        "  if (value && typeof value === \"object\" && !Object.isFrozen(value)) {\n"
        "    for (const child of Object.values(value)) deepFreeze(child);\n"
        "    Object.freeze(value);\n"
        "  }\n"
        "  return value;\n"
        "}\n"
        f"export const TENANT_SCHEMA = deepFreeze({compact_json(schema)});\n"
        f"export const TENANT_CONFIG = deepFreeze({compact_json({'tenant': source['tenant'], 'epoch': source['epoch'], 'namespace': source['namespace'], 'apiVersion': API_VERSION, 'apiPrefix': API_PREFIX})});\n"
    )
    outputs["site/tenant-schema.mjs"] = schema_module.encode("utf-8")

    api_root = f"site/fscmRestApi/resources/{API_VERSION}"
    for resource_name, resource_records in records.items():
        add_json(
            f"{api_root}/{resource_name}.json",
            collection_envelope(resource_name, resource_records),
        )

    child_specs = [
        ("suppliers", "SupplierId", "sites", "supplierSites", "SupplierId"),
        (
            "requisitions",
            "RequisitionHeaderId",
            "lines",
            "requisitionLines",
            "RequisitionHeaderId",
        ),
        (
            "purchaseOrders",
            "POHeaderId",
            "lines",
            "purchaseOrderLines",
            "POHeaderId",
        ),
        (
            "receipts",
            "ReceiptHeaderId",
            "lines",
            "receiptLines",
            "ReceiptHeaderId",
        ),
        (
            "supplierInvoices",
            "InvoiceId",
            "lines",
            "supplierInvoiceLines",
            "InvoiceId",
        ),
    ]
    for parent_resource, parent_key, child_name, child_resource, foreign_key in child_specs:
        for parent in records[parent_resource]:
            parent_id = parent[parent_key]
            children = [
                item
                for item in records[child_resource]
                if item[foreign_key] == parent_id
            ]
            route = (
                f"{API_PREFIX}/{parent_resource}/{parent_id}/child/{child_name}"
            )
            add_json(
                f"{api_root}/{parent_resource}/{parent_id}/child/{child_name}.json",
                collection_envelope(child_resource, children, route=route),
            )

    for po_line in records["purchaseOrderLines"]:
        children = [
            item
            for item in records["purchaseOrderSchedules"]
            if item["POLineId"] == po_line["POLineId"]
        ]
        route = (
            f"{API_PREFIX}/purchaseOrders/{po_line['POHeaderId']}/child/lines/"
            f"{po_line['POLineId']}/child/schedules"
        )
        add_json(
            (
                f"{api_root}/purchaseOrders/{po_line['POHeaderId']}/child/lines/"
                f"{po_line['POLineId']}/child/schedules.json"
            ),
            collection_envelope("purchaseOrderSchedules", children, route=route),
        )
    schedule_by_id = {
        item["ScheduleId"]: item for item in records["purchaseOrderSchedules"]
    }
    line_by_id = {
        item["POLineId"]: item for item in records["purchaseOrderLines"]
    }
    for distribution in records["purchaseOrderDistributions"]:
        schedule = schedule_by_id[distribution["ScheduleId"]]
        line = line_by_id[schedule["POLineId"]]
        route = (
            f"{API_PREFIX}/purchaseOrders/{line['POHeaderId']}/child/lines/"
            f"{line['POLineId']}/child/schedules/{schedule['ScheduleId']}/"
            "child/distributions"
        )
        path = (
            f"{api_root}/purchaseOrders/{line['POHeaderId']}/child/lines/"
            f"{line['POLineId']}/child/schedules/{schedule['ScheduleId']}/"
            "child/distributions.json"
        )
        add_json(
            path,
            collection_envelope(
                "purchaseOrderDistributions", [distribution], route=route
            ),
        )

    output_entries = []
    for path, payload in sorted(outputs.items()):
        logical_count = 1
        if path.endswith(".json"):
            parsed = json.loads(payload)
            if isinstance(parsed, dict) and "items" in parsed:
                logical_count = len(parsed["items"])
            elif path.endswith("seed.json"):
                logical_count = sum(
                    len(items) for items in parsed["resources"].values()
                )
            elif path.endswith("schema.json"):
                logical_count = len(parsed["resources"])
        output_entries.append(
            {
                "path": path,
                "sha256": sha256_bytes(payload),
                "bytes": len(payload),
                "count": logical_count,
            }
        )
    aggregate = sha256_bytes(
        compact_json(
            [
                [entry["path"], entry["sha256"], entry["bytes"], entry["count"]]
                for entry in output_entries
            ]
        ).encode("utf-8")
    )
    resource_registry = {}
    for resource_name, resource_records in records.items():
        path = f"{api_root}/{resource_name}.json"
        payload = outputs[path]
        resource_registry[resource_name] = {
            "count": len(resource_records),
            "path": path.removeprefix("site/"),
            "sha256": sha256_bytes(payload),
            "bytes": len(payload),
        }
    registry = {
        "registryVersion": "1.0.0",
        "profile": source["profile"],
        "epoch": source["epoch"],
        "apiVersion": API_VERSION,
        "canonicalHost": HOST,
        "aggregateSha256": aggregate,
        "generatedOutputCount": len(output_entries),
        "selfExcluded": (
            "registry.json and site/registry.json are excluded to avoid "
            "self-referential hashes"
        ),
        "outputs": output_entries,
        "resources": resource_registry,
    }
    add_json("registry.json", registry)
    add_json("site/registry.json", registry)
    return outputs


def generated_paths_on_disk() -> set[str]:
    paths: set[str] = set()
    roots = [
        ROOT / "site" / "fscmRestApi",
        ROOT / "site" / "data",
    ]
    for generated_root in roots:
        if generated_root.exists():
            for path in generated_root.rglob("*"):
                if path.is_file():
                    paths.add(path.relative_to(ROOT).as_posix())
    for relative in [
        "data/schema.json",
        "data/seed.json",
        "site/tenant-schema.mjs",
        "registry.json",
        "site/registry.json",
    ]:
        if (ROOT / relative).exists():
            paths.add(relative)
    return paths


def check_outputs(outputs: dict[str, bytes]) -> list[str]:
    problems: list[str] = []
    expected = set(outputs)
    actual = generated_paths_on_disk()
    for path in sorted(expected):
        target = ROOT / path
        if not target.exists():
            problems.append(f"missing generated file: {path}")
        elif target.read_bytes() != outputs[path]:
            problems.append(f"stale generated file: {path}")
    for path in sorted(actual - expected):
        problems.append(f"unexpected generated file: {path}")
    return problems


def install_outputs(outputs: dict[str, bytes]) -> None:
    if STAGE_PATH.exists():
        shutil.rmtree(STAGE_PATH)
    backups: dict[str, bytes | None] = {}
    try:
        for relative, payload in outputs.items():
            staged = STAGE_PATH / relative
            staged.parent.mkdir(parents=True, exist_ok=True)
            staged.write_bytes(payload)
            if staged.read_bytes() != payload:
                raise BuildError(f"staged output verification failed: {relative}")
        stale = generated_paths_on_disk() - set(outputs)
        touched = set(outputs) | stale
        for relative in touched:
            target = ROOT / relative
            backups[relative] = target.read_bytes() if target.exists() else None
        for relative in sorted(outputs):
            target = ROOT / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(STAGE_PATH / relative, target)
        for relative in sorted(stale):
            target = ROOT / relative
            if target.exists():
                target.unlink()
        for directory in sorted(
            [ROOT / "site" / "fscmRestApi", ROOT / "site" / "data"],
            key=lambda value: len(value.parts),
            reverse=True,
        ):
            if directory.exists():
                for child in sorted(
                    [item for item in directory.rglob("*") if item.is_dir()],
                    key=lambda value: len(value.parts),
                    reverse=True,
                ):
                    if not any(child.iterdir()):
                        child.rmdir()
    except Exception:
        for relative, payload in backups.items():
            target = ROOT / relative
            if payload is None:
                if target.exists():
                    target.unlink()
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(payload)
        raise
    finally:
        if STAGE_PATH.exists():
            shutil.rmtree(STAGE_PATH)


def build(check: bool = False) -> dict[str, Any]:
    try:
        source = json.loads(SOURCE_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise BuildError(f"unable to load deterministic source: {error}") from error
    validate_source(source)
    records, counters = build_records(source)
    validate_records(records)
    outputs = generate_outputs(source, records, counters)
    if check:
        problems = check_outputs(outputs)
        if problems:
            raise BuildError("\n".join(problems))
    else:
        install_outputs(outputs)
        post_install = check_outputs(outputs)
        if post_install:
            raise BuildError("\n".join(post_install))
    return {
        "resources": len(records),
        "records": sum(len(values) for values in records.values()),
        "outputs": len(outputs),
        "receiptLines": len(records["receiptLines"]),
        "approvalTasks": len(records["approvalTasks"]),
        "documentHistory": len(records["documentHistory"]),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="fail if committed generated files differ; write nothing",
    )
    args = parser.parse_args(argv)
    try:
        summary = build(check=args.check)
    except BuildError as error:
        print(f"build error: {error}", file=sys.stderr)
        return 1
    mode = "verified" if args.check else "generated"
    print(
        f"{mode} {summary['outputs']} files, {summary['records']} records "
        f"across {summary['resources']} resources "
        f"(receipt lines {summary['receiptLines']}, approvals "
        f"{summary['approvalTasks']}, history {summary['documentHistory']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
