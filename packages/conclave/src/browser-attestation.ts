import {
  checkMeasurementConsistency,
  verifyGpuEvidenceNras,
  verifyTdxQuote,
  type GpuEvidenceItem,
} from "../../../lib/attestation.js";

function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

export async function verifyBrowserEvidence(opts: {
  evidence: {
    quote: string;
    gpu_evidence?: GpuEvidenceItem[];
    gpuEvidence?: GpuEvidenceItem[];
    [key: string]: unknown;
  };
  evidenceNonce: string;
  e2ePubkey: string;
  nrasUrl?: string;
  nrasRequestExtra?: Record<string, unknown>;
}) {
  const expectedReportData = await sha256Hex(opts.evidenceNonce + opts.e2ePubkey);
  const quote = base64ToBytes(opts.evidence.quote);
  const tdx = await verifyTdxQuote({ quote });
  const verifiedBinding =
    tdx.signatureVerified && tdx.reportDataHex.slice(0, 64) === expectedReportData;
  const gpuEvidence = opts.evidence.gpu_evidence ?? opts.evidence.gpuEvidence ?? [];
  const gpu = await verifyGpuEvidenceNras({
    gpuEvidence,
    expectedNonceHex: expectedReportData,
    // Browser CORS can block direct NRAS POSTs. This same-origin endpoint is a dumb
    // relay for the request/response only; trust still comes from verifying the
    // signed EAT against NVIDIA's JWKS in this browser.
    nrasUrl: opts.nrasUrl ?? "/api/e2ee/nras",
    nrasRequestExtra: opts.nrasRequestExtra,
  });
  const consistency = checkMeasurementConsistency(tdx.measurements?.mrTd);
  const gates = {
    dcapSignature: tdx.signatureVerified,
    tcbAcceptable: tdx.tcbAcceptable,
    verifiedBinding,
    nvidiaGpu: gpu.verified,
    measurementProvenance: false,
  };

  return {
    browserVerifiedHardwareBoundToKey:
      gates.dcapSignature && gates.tcbAcceptable && gates.verifiedBinding && gates.nvidiaGpu,
    userFacingVerifiedEnclaveAllowed: false,
    expectedReportData,
    tdx: {
      teeType: tdx.teeType,
      tcbStatus: tdx.tcbStatus,
      advisoryIds: tdx.advisoryIds,
      signatureVerified: tdx.signatureVerified,
      tcbAcceptable: tdx.tcbAcceptable,
      reportDataHex: tdx.reportDataHex,
      reportDataPrefix: tdx.reportDataHex.slice(0, 64),
      reportDataLayout:
        "TDX report_data is 64 bytes. Chutes compares bytes 0..31, displayed as the first 64 lowercase hex characters, to SHA256(UTF8(attestation_nonce_hex + e2e_pubkey_b64)). Remaining bytes are exported as observed data, not interpreted by Conclave.",
      measurements: tdx.measurements,
      error: tdx.error,
    },
    gpu: {
      verified: gpu.verified,
      overallResult: gpu.overallResult,
      eatNonceMatches: gpu.eatNonceMatches,
      signatureVerified: gpu.signatureVerified,
      gpuCount: gpu.gpuCount,
      issuer: gpu.issuer,
      eatNonce: gpu.eatNonce,
      perGpu: gpu.perGpu,
      error: gpu.error,
    },
    measurementConsistency: consistency,
    gates,
    claimBoundary:
      gates.dcapSignature && gates.tcbAcceptable && gates.verifiedBinding && gates.nvidiaGpu
        ? "Browser verified genuine TDX + NVIDIA Hopper hardware bound to this E2EE key. Measurement consistency is captured-baseline drift detection only; measurement provenance is false until sek8s is independently reproduced."
        : "Browser verification is partial: the browser verified TDX/DCAP and key binding only if their gates are true; NVIDIA GPU verification is not established unless nvidiaGpu is true. Measurement consistency is captured-baseline drift detection only; measurement provenance is false until sek8s is independently reproduced.",
  };
}
