# Frontend Provenance

Conclave publishes `frontend-provenance.json` with SHA-256 hashes for the frontend assets served to browsers.

## What It Checks

- `/verify.html` fetches `frontend-provenance.json`.
- The browser re-fetches the verifier page assets with `cache: no-store`.
- The browser hashes those assets locally.
- The page reports whether the loaded files match the published manifest.

## What It Means

A passing check means the verifier page in the browser is consistent with the manifest currently served by Conclave.

This is a transparency layer, not full independence by itself, because Conclave serves both the page and the manifest.

## Independent Verification

For independent proof, compare the manifest hashes against a public source checkout or release artifact not served by Conclave.

The manifest includes:

- Git commit and branch at generation time.
- Whether the working tree was dirty when generated.
- SHA-256 hashes for served frontend assets.
- SHA-256 hashes for source files used to build/browser-serve those assets.

The next strengthening step is to publish the source/release artifact in a public repo or mirror, so users can compare the same hashes outside Conclave's infrastructure.
