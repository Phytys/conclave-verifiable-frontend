# Conclave Verifiable Frontend

This repository is the public verification surface for Tao Conclave's browser E2EE frontend.

It contains:

- The browser assets served by Conclave.
- The minimal source needed to rebuild the browser attestation/E2EE bundles.
- A provenance manifest generator.
- An offline receipt verifier for copied E2EE receipts.

## What This Proves

The live Conclave verifier page publishes frontend asset hashes. A reviewer can compare those live hashes against this repository's published build or release manifest.

If the build is byte-reproducible for a release, reviewers can rebuild from source and compare hashes. If not, reviewers can still compare against the published build artifacts and manifest attached to the release.

## Build

```bash
npm install
npm run build
```

The build writes:

```text
packages/conclave/public/frontend-provenance.json
```

## Receipt Verification

After copying raw evidence JSON from Conclave:

```bash
python scripts/verify-conclave-receipt.py receipt.json --local-only
python scripts/verify-conclave-receipt.py receipt.json --full
```

The full mode requires Chutes' documented Python dependencies:

```bash
python -m pip install dcap-qvl nv-attestation-sdk cryptography
```

## Claim Boundary

This repo helps prove that the frontend bytes match a public build/source artifact. It does not prove the public source has no backdoor; that still requires human review.
