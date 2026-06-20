# Publication Checklist

Before making this repository public:

1. Run the safety scan:

   ```bash
   bash scripts/scan-before-public.sh .
   ```

2. Confirm Section 1 is empty.

3. Review every hit in Sections 2-4. Names like `secretKey` in crypto code are expected; live values are not.

4. Confirm the reproducibility gate:

   ```bash
   npm run build
   shasum -a 256 packages/conclave/public/attestation-browser.js packages/conclave/public/e2ee-browser.js packages/conclave/public/verify.js packages/conclave/public/app.js packages/conclave/public/index.html packages/conclave/public/verify.html packages/conclave/public/app.css packages/conclave/public/site.css
   npm run build
   shasum -a 256 packages/conclave/public/attestation-browser.js packages/conclave/public/e2ee-browser.js packages/conclave/public/verify.js packages/conclave/public/app.js packages/conclave/public/index.html packages/conclave/public/verify.html packages/conclave/public/app.css packages/conclave/public/site.css
   ```

5. Only claim "rebuild from source and compare" if the hashes match.

6. After creating the first public commit, let GitHub Actions generate the release manifest from that commit.

Never publish `receipt.json`, logs, `.env` files, private deployment files, or local virtualenvs.
