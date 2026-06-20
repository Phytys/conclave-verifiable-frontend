const $ = (s) => document.querySelector(s);

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(s) {
  const normalized = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256TextHex(s) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

async function sha256BytesHex(bytes) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

async function sha256ArrayBufferHex(buf) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

function row(label, ok, detail) {
  const cls = ok ? "pass" : "fail";
  return `<li class="${cls}"><strong>${escapeHtml(label)}:</strong> ${ok ? "passed" : "not passed"}${detail ? ` <span>${escapeHtml(detail)}</span>` : ""}</li>`;
}

function info(label, value) {
  return `<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value || "unknown")}</li>`;
}

async function checkFrontendProvenance() {
  const out = $("#frontendProvenanceResult");
  if (!out) return;
  try {
    const manifestRes = await fetch("/frontend-provenance.json", { cache: "no-store" });
    if (!manifestRes.ok) throw new Error(`manifest HTTP ${manifestRes.status}`);
    const manifest = await manifestRes.json();
    const assets = Array.isArray(manifest.served_assets) ? manifest.served_assets : [];
    const browserAssets = assets.filter((a) =>
      [
        "packages/conclave/public/verify.html",
        "packages/conclave/public/verify.js",
        "packages/conclave/public/attestation-browser.js",
        "packages/conclave/public/app.css",
        "packages/conclave/public/site.css",
      ].includes(a.path),
    );
    const checks = [];
    for (const asset of browserAssets) {
      const publicPath = `/${asset.path.replace("packages/conclave/public/", "")}`;
      const res = await fetch(publicPath, { cache: "no-store" });
      if (!res.ok) {
        checks.push({ path: publicPath, ok: false, detail: `HTTP ${res.status}` });
        continue;
      }
      const actual = await sha256ArrayBufferHex(await res.arrayBuffer());
      checks.push({ path: publicPath, ok: actual === asset.sha256?.hex, detail: actual });
    }
    const allOk = checks.length > 0 && checks.every((c) => c.ok);
    out.innerHTML = `
      <div class="verify-result-head ${allOk ? "pass" : "fail"}">
        <h3>${allOk ? "Frontend hashes match manifest" : "Frontend hash check failed"}</h3>
        <p>${allOk
          ? "The verifier page assets loaded by this browser match the published frontend manifest."
          : "One or more loaded assets did not match the published manifest. Do not rely on this page until investigated."}</p>
      </div>
      <ul class="verify-checks">
        ${checks.map((c) => row(c.path, c.ok, c.ok ? c.detail.slice(0, 16) + "…" : c.detail)).join("")}
      </ul>
      <details class="verify-technical">
        <summary>Manifest details</summary>
        <ul>
          ${info("Manifest schema", manifest.schema)}
          ${info("Generated", manifest.generated_at)}
          ${info("Git commit", manifest.git?.commit)}
          ${info("Git branch", manifest.git?.branch)}
          ${info("Git dirty at build", String(manifest.git?.dirty))}
        </ul>
        <p>
          This proves consistency with Conclave's served manifest only. The independent check is to compare
          these hashes against source or a release mirror outside Conclave's infrastructure.
        </p>
      </details>
    `;
  } catch (e) {
    out.innerHTML = `<div class="verify-result-head fail"><h3>Frontend provenance unavailable</h3><p>${escapeHtml(e.message || e)}</p></div>`;
  }
}

function summarizeReceipt(r) {
  return {
    schema: r?.schema,
    model: r?.session?.model_label || r?.session?.model_id,
    instance: r?.session?.instance_id,
    generatedAt: r?.generated_at,
    kem: r?.session?.kem,
    formulaStatus: r?.binding_formula?.status,
    formulaSource: r?.binding_formula?.source,
    commandStatus: r?.external_verification?.copyable_commands_status,
  };
}

function extractReportDataHexFromQuote(quoteB64) {
  try {
    const quoteBytes = base64ToBytes(quoteB64 || "");
    if (quoteBytes.length < 632) return { hex: "", error: `TDX quote too short: ${quoteBytes.length} bytes` };
    const reportData = quoteBytes.slice(48 + 520, 48 + 584);
    return { hex: bytesToHex(reportData), error: "" };
  } catch (e) {
    return { hex: "", error: `Invalid base64 TDX quote: ${e.message || e}` };
  }
}

async function checkReceipt(receipt) {
  const raw = receipt.raw_inputs || {};
  const quote = receipt.quote_observed || {};
  const turn = receipt.turn_binding || {};
  const obs = receipt.conclave_observations_non_authoritative || {};
  const expected = await sha256TextHex(`${raw.attestation_nonce_hex || ""}${raw.e2e_pubkey_b64 || ""}`);
  const rawQuote = extractReportDataHexFromQuote(raw.tdx_quote_b64);
  const reportPrefix = rawQuote.hex.slice(0, 64).toLowerCase();
  const exportedReportPrefix = String(quote.report_data_prefix_hex || quote.report_data_hex || "").slice(0, 64).toLowerCase();
  let ciphertextHash = "";
  let ciphertextError = "";
  try {
    ciphertextHash = turn.encrypted_request_blob_b64
      ? await sha256BytesHex(base64ToBytes(turn.encrypted_request_blob_b64))
      : "";
  } catch (e) {
    ciphertextError = `Invalid base64 ciphertext: ${e.message || e}`;
  }
  return {
    summary: summarizeReceipt(receipt),
    expectedReportDataHex: expected,
    rawQuoteReportDataPrefixHex: reportPrefix,
    exportedReportDataPrefixHex: exportedReportPrefix,
    ciphertextHashHex: ciphertextHash,
    errors: { quote: rawQuote.error, ciphertext: ciphertextError },
    checks: {
      schema: receipt.schema === "conclave.e2ee.attestation.v1",
      rawInputs: !!(raw.attestation_nonce_hex && raw.e2e_pubkey_b64 && raw.tdx_quote_b64),
      nonceFormat: /^[0-9a-fA-F]{64}$/.test(String(raw.attestation_nonce_hex || "")),
      pubkeyPresent: !!raw.e2e_pubkey_b64,
      quoteExtracted: !!rawQuote.hex,
      binding: !!rawQuote.hex && expected === reportPrefix,
      parsedQuoteCrossCheck: !exportedReportPrefix || exportedReportPrefix === reportPrefix,
      ciphertext: !!turn.encrypted_request_blob_sha256_hex && ciphertextHash === turn.encrypted_request_blob_sha256_hex,
      provenanceHonest: obs.measurement_provenance_verified === false,
    },
    vendor: null,
  };
}

async function runVendorCheck(receipt) {
  if (!window.ConclaveAttestation?.verifyBrowserEvidence) {
    return { available: false, error: "Browser attestation verifier bundle did not load." };
  }
  const raw = receipt.raw_inputs || {};
  try {
    const verified = await window.ConclaveAttestation.verifyBrowserEvidence({
      evidence: {
        quote: raw.tdx_quote_b64,
        gpu_evidence: raw.gpu_evidence || [],
        certificate: raw.certificate_b64,
      },
      evidenceNonce: raw.attestation_nonce_hex,
      e2ePubkey: raw.e2e_pubkey_b64,
      nrasUrl: "/api/e2ee/nras",
      nrasRequestExtra: { chuteId: receipt.session?.chute_id },
    });
    return {
      available: true,
      ok: !!verified.browserVerifiedHardwareBoundToKey,
      verified,
    };
  } catch (e) {
    return { available: false, error: e.message || String(e) };
  }
}

function renderResult(receipt, local, vendor) {
  const s = local.summary;
  const allLocal = Object.values(local.checks).every(Boolean);
  const vendorText = vendor?.available
    ? row("Intel/NVIDIA browser verifier", vendor.ok, vendor.ok ? "hardware evidence and key binding verified in this browser" : vendor.verified?.claimBoundary || "vendor verification did not pass")
    : `<li class="warn"><strong>Intel/NVIDIA browser verifier:</strong> not run <span>${escapeHtml(vendor?.error || "same-origin verifier unavailable")}</span></li>`;
  return `
    <div class="verify-result-head ${allLocal ? "pass" : "fail"}">
      <h2>${allLocal ? "Receipt checks passed" : "Receipt needs attention"}</h2>
      <p>${allLocal
        ? "This receipt checks out locally: the raw TDX quote contains the nonce + public key binding, and the ciphertext hash matches the encrypted request for this turn."
        : "One or more local receipt checks failed. Do not treat this receipt as proof until the failing item is understood."}</p>
    </div>

    <section class="verify-meaning">
      <h3>What this means</h3>
      <p>
        You do not have to trust Conclave's green checkmark for this part: this page recomputes the binding from the raw receipt.
        A passing receipt means the turn was encrypted to a public key bound into the TDX attestation evidence.
      </p>
    </section>

    <div class="verify-grid">
      <section>
        <h3>Plain-English Summary</h3>
        <ul>
          ${info("Model", s.model)}
          ${info("Instance", s.instance)}
          ${info("Generated", s.generatedAt)}
          ${info("Post-quantum KEM", s.kem)}
        </ul>
      </section>
      <section>
        <h3>Checks</h3>
        <ul class="verify-checks">
          ${row("Receipt schema", local.checks.schema)}
          ${row("Raw evidence present", local.checks.rawInputs)}
          ${row("Attestation nonce format", local.checks.nonceFormat)}
          ${row("TDX report_data extracted from raw quote", local.checks.quoteExtracted, local.errors.quote)}
          ${row("Nonce + public key matches raw quote report_data", local.checks.binding)}
          ${row("Conclave parsed quote observation matches raw quote", local.checks.parsedQuoteCrossCheck)}
          ${row("Ciphertext hash matches this turn", local.checks.ciphertext)}
          ${row("Software provenance not overclaimed", local.checks.provenanceHonest)}
          ${vendorText}
        </ul>
      </section>
    </div>

    <details class="verify-technical">
      <summary>Technical details</summary>
      <ul>
        ${info("Expected report_data", local.expectedReportDataHex)}
        ${info("Raw quote report_data prefix", local.rawQuoteReportDataPrefixHex)}
        ${info("Conclave exported observation prefix", local.exportedReportDataPrefixHex)}
        ${info("Computed ciphertext hash", local.ciphertextHashHex)}
        ${info("Exported ciphertext hash", receipt.turn_binding?.encrypted_request_blob_sha256_hex)}
        ${info("Binding formula status", s.formulaStatus)}
        ${info("Binding formula source", s.formulaSource)}
      </ul>
      <p>
        This page verifies the receipt artifact. It still does not prove that the frontend bundle was honest
        before encryption; that requires independent frontend provenance.
      </p>
    </details>
  `;
}

async function verifyReceipt() {
  const out = $("#verifyResult");
  out.hidden = false;
  out.innerHTML = "<p>Checking receipt…</p>";
  try {
    const receipt = JSON.parse($("#receiptInput").value);
    const local = await checkReceipt(receipt);
    const vendor = await runVendorCheck(receipt);
    out.innerHTML = renderResult(receipt, local, vendor);
  } catch (e) {
    out.innerHTML = `<div class="verify-result-head fail"><h2>Could not read receipt</h2><p>${escapeHtml(e.message || e)}</p></div>`;
  }
}

function loadSample() {
  $("#receiptInput").value = JSON.stringify({
    schema: "conclave.e2ee.attestation.v1",
    generated_at: new Date().toISOString(),
    session: { model_label: "Example", instance_id: "example", kem: "ML-KEM-768" },
    binding_formula: { status: "confirmed_by_chutes_style_external_verifier" },
    raw_inputs: {
      attestation_nonce_hex: "00",
      e2e_pubkey_b64: "AA==",
      tdx_quote_b64: "AA==",
      gpu_evidence: [],
    },
    quote_observed: { report_data_prefix_hex: "sample-will-fail" },
    turn_binding: { encrypted_request_blob_b64: "AA==", encrypted_request_blob_sha256_hex: "sample-will-fail" },
    conclave_observations_non_authoritative: { measurement_provenance_verified: false },
  }, null, 2);
}

$("#verifyReceiptBtn")?.addEventListener("click", verifyReceipt);
$("#sampleReceiptBtn")?.addEventListener("click", loadSample);
$("#clearReceiptBtn")?.addEventListener("click", () => {
  $("#receiptInput").value = "";
  $("#verifyResult").hidden = true;
});

checkFrontendProvenance();
