#!/usr/bin/env python3
"""Verify a Tao Conclave browser E2EE proof receipt.

Usage:
  python scripts/verify-conclave-receipt.py receipt.json --local-only
  python scripts/verify-conclave-receipt.py receipt.json --full
  pbpaste | python scripts/verify-conclave-receipt.py - --local-only

The local checks use only Python's standard library. The full checks follow
Chutes' public tee-verification.md flow and require:

  pip install dcap-qvl nv-attestation-sdk cryptography
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import binascii
import hashlib
import json
import re
import sys
from dataclasses import dataclass
from typing import Any


SCHEMA = "conclave.e2ee.attestation.v1"
NONCE_RE = re.compile(r"^[0-9a-fA-F]{64}$")


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""


def read_receipt(path: str) -> dict[str, Any]:
    raw = sys.stdin.read() if path == "-" else open(path, "r", encoding="utf-8").read()
    return json.loads(raw)


def b64decode(value: str) -> bytes:
    padded = value + "=" * (-len(value) % 4)
    return base64.b64decode(padded, validate=True)


def extract_report_data_hex_from_quote(quote_b64: str) -> tuple[str, str]:
    try:
        quote_bytes = b64decode(quote_b64)
    except (binascii.Error, ValueError) as exc:
        return "", f"invalid base64 TDX quote: {exc}"
    if len(quote_bytes) < 632:
        return "", f"TDX quote too short: {len(quote_bytes)} bytes"
    # Chutes' verifier: TD report starts at byte offset 48; report_data is
    # bytes 520..584 inside that TD report. The first 32 bytes bind nonce+key.
    td_report_bytes = quote_bytes[48:632]
    return td_report_bytes[520:584].hex().lower(), ""


def expected_report_data(receipt: dict[str, Any]) -> str:
    raw = receipt.get("raw_inputs") or {}
    nonce = str(raw.get("attestation_nonce_hex") or "")
    pubkey = str(raw.get("e2e_pubkey_b64") or "")
    # This intentionally matches Chutes' published verifier:
    # hashlib.sha256((nonce + e2e_pubkey).encode()).hexdigest().lower()
    return hashlib.sha256((nonce + pubkey).encode()).hexdigest().lower()


def local_checks(receipt: dict[str, Any]) -> tuple[list[Check], dict[str, str]]:
    raw = receipt.get("raw_inputs") or {}
    quote = receipt.get("quote_observed") or {}
    turn = receipt.get("turn_binding") or {}
    observations = receipt.get("conclave_observations_non_authoritative") or {}

    expected = expected_report_data(receipt)
    report_data_hex, quote_error = extract_report_data_hex_from_quote(str(raw.get("tdx_quote_b64") or ""))
    observed = report_data_hex[:64]
    exported_observed = str(quote.get("report_data_prefix_hex") or quote.get("report_data_hex") or "")[:64].lower()
    blob_b64 = str(turn.get("encrypted_request_blob_b64") or "")
    try:
        computed_blob_hash = hashlib.sha256(b64decode(blob_b64)).hexdigest() if blob_b64 else ""
        ciphertext_error = ""
    except (binascii.Error, ValueError) as exc:
        computed_blob_hash = ""
        ciphertext_error = f"invalid base64 ciphertext: {exc}"
    exported_blob_hash = str(turn.get("encrypted_request_blob_sha256_hex") or "").lower()
    nonce = str(raw.get("attestation_nonce_hex") or "")
    pubkey = str(raw.get("e2e_pubkey_b64") or "")

    checks = [
        Check("receipt schema", receipt.get("schema") == SCHEMA, str(receipt.get("schema") or "")),
        Check(
            "raw evidence present",
            bool(raw.get("attestation_nonce_hex") and raw.get("e2e_pubkey_b64") and raw.get("tdx_quote_b64")),
        ),
        Check("attestation nonce format", bool(NONCE_RE.fullmatch(nonce)), "must be 64 hex characters"),
        Check("E2EE public key present", bool(pubkey)),
        Check("TDX report_data extracted from raw quote", bool(report_data_hex), quote_error),
        Check("nonce + public key matches raw quote report_data", bool(report_data_hex) and expected == observed),
        Check(
            "Conclave parsed quote observation matches raw quote",
            not exported_observed or exported_observed == observed,
            "non-authoritative cross-check",
        ),
        Check("ciphertext hash matches this turn", bool(exported_blob_hash) and computed_blob_hash == exported_blob_hash, ciphertext_error),
        Check(
            "software provenance not overclaimed",
            observations.get("measurement_provenance_verified") is False,
            "must remain false until sek8s is independently reproduced",
        ),
    ]
    derived = {
        "expected_report_data_hex": expected,
        "raw_quote_report_data_prefix_hex": observed,
        "exported_quote_observation_prefix_hex": exported_observed,
        "computed_ciphertext_sha256_hex": computed_blob_hash,
        "exported_ciphertext_sha256_hex": exported_blob_hash,
    }
    return checks, derived


def verify_tdx_full(receipt: dict[str, Any]) -> tuple[Check, str]:
    try:
        from dcap_qvl import get_collateral_and_verify
    except Exception as exc:  # pragma: no cover - depends on optional user env
        return Check("Intel TDX quote", False, f"missing dcap-qvl: {exc}"), ""

    quote_b64 = receipt["raw_inputs"]["tdx_quote_b64"]
    quote_bytes = b64decode(quote_b64)
    verified_report = asyncio.run(get_collateral_and_verify(quote_bytes))
    report = json.loads(verified_report.to_json())

    status = report.get("status", "Unknown")
    if status != "UpToDate":
        return Check("Intel TDX quote", False, f"status={status}"), ""

    td_report = report.get("report", {}).get("TD10", {})
    td_attributes = td_report.get("td_attributes", "")
    if td_attributes:
        attr_value = int.from_bytes(bytes.fromhex(td_attributes), byteorder="little")
        if attr_value & 1:
            return Check("Intel TDX quote", False, "TD debug mode is enabled"), ""

    expected = expected_report_data(receipt)
    report_data_hex, quote_error = extract_report_data_hex_from_quote(quote_b64)
    if quote_error:
        return Check("Intel TDX quote", False, quote_error), expected
    extracted = report_data_hex[:64]
    if extracted != expected:
        return Check("Intel TDX quote", False, "report_data mismatch"), expected

    return Check("Intel TDX quote", True, f"status={status}"), expected


def verify_gpu_full(receipt: dict[str, Any], expected: str) -> Check:
    try:
        from nv_attestation_sdk.attestation import Attestation, Devices, Environment
    except Exception as exc:  # pragma: no cover - depends on optional user env
        return Check("NVIDIA GPU evidence", False, f"missing nv-attestation-sdk: {exc}")

    client = Attestation()
    client.add_verifier(Devices.GPU, Environment.REMOTE, "", "")
    client.set_nonce(expected)
    ok = client.attest(receipt["raw_inputs"].get("gpu_evidence") or [])
    return Check("NVIDIA GPU evidence", bool(ok), "NRAS remote attestation")


def print_report(receipt: dict[str, Any], checks: list[Check], derived: dict[str, str]) -> int:
    session = receipt.get("session") or {}
    print("Tao Conclave E2EE receipt verification")
    print("=" * 42)
    print(f"Model: {session.get('model_label') or session.get('model_id') or 'unknown'}")
    print(f"Instance: {session.get('instance_id') or 'unknown'}")
    print(f"Generated: {receipt.get('generated_at') or 'unknown'}")
    print(f"KEM: {session.get('kem') or 'unknown'}")
    print()
    for check in checks:
        marker = "PASS" if check.ok else "FAIL"
        extra = f" ({check.detail})" if check.detail else ""
        print(f"[{marker}] {check.name}{extra}")
    print()
    print("Derived values")
    print(f"  expected_report_data_hex: {derived.get('expected_report_data_hex', '')}")
    print(f"  raw_quote_report_data_prefix_hex: {derived.get('raw_quote_report_data_prefix_hex', '')}")
    print(f"  exported_quote_observation_prefix_hex: {derived.get('exported_quote_observation_prefix_hex', '')}")
    print(f"  computed_ciphertext_sha256_hex: {derived.get('computed_ciphertext_sha256_hex', '')}")
    print(f"  exported_ciphertext_sha256_hex: {derived.get('exported_ciphertext_sha256_hex', '')}")
    print()
    print("Limit: this verifies the receipt and attestation evidence. It does not prove the frontend bundle")
    print("was honest before encryption; that requires independent frontend provenance.")
    return 0 if all(c.ok for c in checks) else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify a Tao Conclave browser E2EE proof receipt")
    parser.add_argument("receipt", help="Path to receipt JSON, or '-' for stdin")
    parser.add_argument("--local-only", action="store_true", help="Run only stdlib receipt consistency checks")
    parser.add_argument("--full", action="store_true", help="Also run Chutes-style Intel/NVIDIA attestation checks")
    args = parser.parse_args()

    if args.local_only and args.full:
        parser.error("choose either --local-only or --full")
    receipt = read_receipt(args.receipt)
    checks, derived = local_checks(receipt)

    if args.full:
        try:
            tdx_check, expected = verify_tdx_full(receipt)
        except Exception as exc:
            tdx_check, expected = Check("Intel TDX quote", False, str(exc)), ""
        checks.append(tdx_check)
        if expected:
            try:
                checks.append(verify_gpu_full(receipt, expected))
            except Exception as exc:
                checks.append(Check("NVIDIA GPU evidence", False, str(exc)))

    return print_report(receipt, checks, derived)


if __name__ == "__main__":
    raise SystemExit(main())
