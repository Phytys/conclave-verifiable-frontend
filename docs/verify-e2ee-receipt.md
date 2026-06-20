# Verify a Conclave E2EE Receipt

Conclave's `Verify this E2EE turn` panel can export a raw JSON receipt. The receipt is meant to be checked outside the chat UI.

## Status

The binding formula and field mapping were confirmed on 2026-06-20 with a real Conclave receipt:

- Intel TDX verification passed with `dcap-qvl` and `status=UpToDate`.
- NVIDIA GPU evidence passed against NRAS with `nv-attestation-sdk`.
- The raw TDX quote's `report_data` prefix matched `SHA256(attestation_nonce_hex + e2e_pubkey_b64)`.
- The ciphertext hash matched the encrypted request blob exported in the receipt.

## What It Can Prove

- The receipt contains the raw TDX quote, GPU evidence, nonce, E2EE public key, and encrypted request blob.
- The verifier recomputes `SHA256((attestation_nonce_hex + e2e_pubkey_b64).encode())`, matching Chutes' public `tee-verification.md` example.
- The verifier extracts `report_data` directly from the raw TDX quote bytes and checks that the digest matches the first 32 bytes.
- The verifier checks that the exported ciphertext hash matches the encrypted request blob in the receipt.

## What It Cannot Prove

- It does not prove the Conclave frontend bundle was honest before encryption.
- It does not prove exact source/build provenance for the Chutes runtime. Measurement provenance remains false until sek8s is independently reproduced.
- It does not mean no computation saw plaintext: the verified TEE must decrypt the prompt to answer.

## Run Local Receipt Checks

Normal users can use `/verify.html`. These command-line checks require only Python's standard library and verify the same raw-quote binding without trusting Conclave's parsed observation:

```bash
pbpaste | python scripts/verify-conclave-receipt.py - --local-only
```

Or save the copied receipt as `receipt.json`:

```bash
python scripts/verify-conclave-receipt.py receipt.json --local-only
```

## Run Chutes-Style Full Checks

Install Chutes' documented verifier dependencies:

```bash
python -m pip install dcap-qvl nv-attestation-sdk cryptography
```

Note: NVIDIA prints a deprecation warning for `nv-attestation-sdk` and asks users to migrate to its C++ SDK before September 15, 2026. The current Chutes public verification guide still documents the Python SDK path.

Then run:

```bash
python scripts/verify-conclave-receipt.py receipt.json --full
```

The full check follows Chutes' published verifier shape:

- `dcap-qvl` verifies the Intel TDX quote and TCB status.
- The verifier extracts `report_data` from the raw quote at Chutes' documented offsets and checks it against the receipt nonce and E2EE public key.
- `nv-attestation-sdk` verifies GPU evidence with NVIDIA NRAS using the same expected report data as nonce.

If the full check passes, the receipt has been validated outside Conclave's UI using the same verifier flow Chutes documents.
