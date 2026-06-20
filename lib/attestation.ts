/**
 * Isomorphic TDX attestation verification via @phala/dcap-qvl.
 *
 * Built to RELOCATE: this same module runs server-side (Node, admin diagnostic)
 * today and in the browser (WASM/opt-in E2EE mode) later — @phala/dcap-qvl is a
 * pure-JS isomorphic verifier (no native deps). We deliberately use the pure-JS
 * package, NOT the deprecated @phala/dcap-qvl-{web,node} WASM builds, which shipped
 * a QE-identity verification bypass (GHSA-796p-j2gh-9m2q) before being superseded.
 *
 * verifyTdxQuote() is gate 1 (Intel DCAP signature chain + TCB). verifyGpuEvidenceNras()
 * is gate 2 (NVIDIA GPU evidence via NRAS, bound to our key). Of the four gates
 * (DCAP signature, TCB, NVIDIA GPU evidence, measurement provenance) that turn the
 * hash BINDING into ATTESTATION, only the measurement gate remains. Even gates 1+2
 * green prove "genuine TDX TEE on genuine NVIDIA GPUs bound to our key" but NOT
 * "running the code we expect" — that needs measurement provenance. Do not let any
 * subset earn a "verified enclave" claim on its own.
 */
import {
  getCollateral,
  QuoteVerifier,
  Quote,
  PHALA_PCCS_URL,
} from "@phala/dcap-qvl";
import { createRemoteJWKSet, jwtVerify, decodeJwt } from "jose";

export type TdxVerification = {
  /** verify() did not throw: signature chain to Intel root + QE identity OK. */
  signatureVerified: boolean;
  /** Raw Intel TCB status string (e.g. "UpToDate", "SWHardeningNeeded"). */
  tcbStatus: string;
  /** Whether tcbStatus is in the accepted policy allowlist. */
  tcbAcceptable: boolean;
  /** signatureVerified && tcbAcceptable && teeType==="tdx". NOT the full claim. */
  verified: boolean;
  teeType: "tdx" | "sgx" | "unknown";
  /** Full 64-byte report_data hex from the SIGNATURE-VERIFIED quote. */
  reportDataHex: string;
  advisoryIds: string[];
  measurements?: {
    mrTd: string;
    rtMr0: string;
    rtMr1: string;
    rtMr2: string;
    rtMr3: string;
    mrSeam: string;
    tdAttributes: string;
    xfam: string;
  };
  /** True when the failure is reachability (PCCS/collateral), not a real reject. */
  reachabilityFailure: boolean;
  error?: string;
};

function defaultTcbAllowlist(): string[] {
  const raw =
    (typeof process !== "undefined" && process.env && process.env.CONCLAVE_TCB_ALLOWLIST) || "UpToDate";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

function hex(u8?: Uint8Array): string {
  return u8 ? Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("") : "";
}

function looksLikeReachability(msg: string): boolean {
  return /collateral|fetch|network|timeout|ENOTFOUND|ECONNREFUSED|getaddrinfo|429|5\d\d/i.test(msg);
}

/**
 * Verify a raw TDX quote against Intel's trust chain via DCAP collateral.
 * Async because it fetches collateral (PCK certs, TCB info, QE identity) from a PCCS.
 */
export async function verifyTdxQuote(opts: {
  quote: Uint8Array | Buffer;
  pccsUrl?: string;
  nowSec?: number;
  tcbAllowlist?: string[];
}): Promise<TdxVerification> {
  const allow = opts.tcbAllowlist ?? defaultTcbAllowlist();
  const base: TdxVerification = {
    signatureVerified: false,
    tcbStatus: "Unknown",
    tcbAcceptable: false,
    verified: false,
    teeType: "unknown",
    reportDataHex: "",
    advisoryIds: [],
    reachabilityFailure: false,
  };

  let parsed: Quote;
  try {
    parsed = Quote.parse(opts.quote);
  } catch (e: any) {
    return { ...base, error: `quote parse failed: ${e?.message ?? e}` };
  }
  base.teeType =
    parsed.report.type === "sgx"
      ? "sgx"
      : parsed.report.type === "td10" || parsed.report.type === "td15"
        ? "tdx"
        : "unknown";

  let collateral;
  try {
    collateral = await getCollateral(opts.pccsUrl ?? PHALA_PCCS_URL, opts.quote);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    return { ...base, reachabilityFailure: true, error: `collateral fetch failed: ${msg}` };
  }

  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  let result;
  try {
    // newProd(): Intel production root CA; allowDebug defaults false (Chutes requires debug off).
    result = QuoteVerifier.newProd().verify(opts.quote, collateral, now);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    return { ...base, reachabilityFailure: looksLikeReachability(msg), error: `dcap verify failed: ${msg}` };
  }

  base.signatureVerified = true;
  base.tcbStatus = result.status;
  base.advisoryIds = result.advisory_ids ?? [];
  base.tcbAcceptable = allow.includes(result.status);

  const td = result.report.asTd10() ?? result.report.asTd15()?.base ?? null;
  if (td) {
    base.reportDataHex = hex(td.reportData);
    base.measurements = {
      mrTd: hex(td.mrTd),
      rtMr0: hex(td.rtMr0),
      rtMr1: hex(td.rtMr1),
      rtMr2: hex(td.rtMr2),
      rtMr3: hex(td.rtMr3),
      mrSeam: hex(td.mrSeam),
      tdAttributes: hex(td.tdAttributes),
      xfam: hex(td.xfam),
    };
  }
  base.verified = base.signatureVerified && base.tcbAcceptable && base.teeType === "tdx";
  return base;
}

// ---------------------------------------------------------------------------
// Gate 2 — NVIDIA GPU evidence verification via NRAS (NVIDIA Remote Attestation
// Service). Also RELOCATABLE: NRAS is plain HTTPS + the EAT is an ES384 JWT we
// verify against NRAS's JWKS using `jose` (isomorphic). A verified Intel TDX
// quote (gate 1) covers the CPU/enclave but NOT the GPUs the model runs on; this
// gate closes that path AND ties GPU genuineness to OUR key by requiring the EAT's
// eat_nonce to equal SHA256(nonce + e2e_pubkey) — the same value bound into the
// TDX report_data. Without that nonce check, a genuine-but-unrelated GPU quote
// would pass; with it, the GPU evidence is bound to the key we encrypt to.
// ---------------------------------------------------------------------------

const NRAS_GPU_URL = "https://nras.attestation.nvidia.com/v4/attest/gpu";
const NRAS_JWKS_URL = "https://nras.attestation.nvidia.com/.well-known/jwks.json";

export type GpuEvidenceItem = {
  /** Base64 SPDM request+response evidence blob. */
  evidence: string;
  /** Base64 PEM device certificate chain to the NVIDIA root. */
  certificate: string;
  arch?: string;
};

export type GpuVerification = {
  /** signatureVerified && overallResult && eatNonceMatches && issuer is NVIDIA. */
  verified: boolean;
  /** NRAS overall verdict (x-nvidia-overall-att-result) from the SIGNED EAT. */
  overallResult: boolean;
  /** eat_nonce === expected SHA256(nonce + e2e_pubkey): GPU bound to OUR key. */
  eatNonceMatches: boolean;
  /** Overall EAT signature verified (ES384) against NRAS JWKS. */
  signatureVerified: boolean;
  gpuCount: number;
  issuer?: string;
  eatNonce?: string;
  /**
   * Per-GPU claims, DECODE-ONLY (signature NOT independently re-verified here).
   * Surfaced for transparency; the trust decision rests on the signature-verified
   * overall token, whose x-nvidia-overall-att-result already aggregates per-GPU.
   */
  perGpu: Array<{
    key: string;
    reportNonceMatch?: unknown;
    secboot?: unknown;
    dbgstat?: unknown;
    measres?: unknown;
  }>;
  reachabilityFailure: boolean;
  error?: string;
};

/** Tolerantly locate the overall EAT + per-GPU map in a (possibly SDK-wrapped) detached EAT bundle. */
function extractEatBundle(bundle: unknown): {
  overallJwt?: string;
  gpuMap?: Record<string, string>;
} {
  let overallJwt: string | undefined;
  let gpuMap: Record<string, string> | undefined;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      if (node.length === 2 && node[0] === "JWT" && typeof node[1] === "string") {
        try {
          const p = decodeJwt(node[1]) as Record<string, unknown>;
          // The NRAS overall token carries this claim; the SDK wrapper token does not.
          if (p && p["x-nvidia-overall-att-result"] !== undefined) overallJwt = node[1];
        } catch {
          /* not a decodable JWT; ignore */
        }
      }
      for (const x of node) visit(x);
    } else if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (!gpuMap && keys.some((k) => /^GPU-\d+$/i.test(k))) {
        gpuMap = {};
        for (const k of keys) if (/^GPU-\d+$/i.test(k)) gpuMap[k] = String(obj[k]);
      }
      for (const k of keys) visit(obj[k]);
    }
  };
  visit(bundle);
  return { overallJwt, gpuMap };
}

/**
 * Verify Chutes' per-GPU evidence against NRAS and bind it to our key/freshness.
 * `expectedNonceHex` MUST be SHA256(chutes_nonce + e2e_pubkey) (64 lowercase hex) —
 * the same value bound into the TDX quote's report_data — so a pass proves the GPUs
 * are genuine AND tied to the public key we encapsulate to.
 */
export async function verifyGpuEvidenceNras(opts: {
  gpuEvidence: GpuEvidenceItem[];
  expectedNonceHex: string;
  arch?: string;
  nrasUrl?: string;
  jwksUrl?: string;
  nrasRequestExtra?: Record<string, unknown>;
}): Promise<GpuVerification> {
  const base: GpuVerification = {
    verified: false,
    overallResult: false,
    eatNonceMatches: false,
    signatureVerified: false,
    gpuCount: Array.isArray(opts.gpuEvidence) ? opts.gpuEvidence.length : 0,
    perGpu: [],
    reachabilityFailure: false,
  };
  if (!Array.isArray(opts.gpuEvidence) || opts.gpuEvidence.length === 0) {
    return { ...base, error: "no gpu_evidence" };
  }
  const expected = String(opts.expectedNonceHex || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    return { ...base, error: `expectedNonceHex must be 64 hex chars (got ${expected.length})` };
  }

  const arch = (opts.arch ?? opts.gpuEvidence[0]?.arch ?? "HOPPER").toUpperCase();
  const body = {
    ...(opts.nrasRequestExtra ?? {}),
    nonce: expected,
    arch,
    evidence_list: opts.gpuEvidence.map((g) => ({
      evidence: g.evidence,
      certificate: g.certificate,
    })),
    claims_version: "3.0",
  };

  let res: Response;
  try {
    res = await fetch(opts.nrasUrl ?? NRAS_GPU_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e: any) {
    return { ...base, reachabilityFailure: true, error: `NRAS request failed: ${String(e?.message ?? e)}` };
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    return {
      ...base,
      reachabilityFailure: res.status === 429 || res.status >= 500,
      error: `NRAS HTTP ${res.status}: ${txt.slice(0, 300)}`,
    };
  }

  let bundle: unknown;
  try {
    bundle = await res.json();
  } catch (e: any) {
    return { ...base, error: `NRAS response not JSON: ${String(e?.message ?? e)}` };
  }

  const { overallJwt, gpuMap } = extractEatBundle(bundle);
  if (!overallJwt) {
    return { ...base, error: "could not locate overall EAT in NRAS response" };
  }

  // Verify the overall EAT signature against NRAS's published JWKS. Restrict to
  // ES384 to avoid algorithm-confusion. This is what makes the result trustworthy
  // when the EAT is relayed (browser/proxy) rather than read straight off TLS.
  let payload: Record<string, unknown>;
  try {
    const jwks = createRemoteJWKSet(new URL(opts.jwksUrl ?? NRAS_JWKS_URL));
    const r = await jwtVerify(overallJwt, jwks, { algorithms: ["ES384"] });
    payload = r.payload as Record<string, unknown>;
    base.signatureVerified = true;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    return { ...base, reachabilityFailure: looksLikeReachability(msg), error: `EAT signature verify failed: ${msg}` };
  }

  base.issuer = String(payload.iss ?? "");
  base.overallResult = payload["x-nvidia-overall-att-result"] === true;
  base.eatNonce = String(payload.eat_nonce ?? "").toLowerCase();
  base.eatNonceMatches = !!base.eatNonce && base.eatNonce === expected;

  for (const [key, jwt] of Object.entries(gpuMap ?? {})) {
    let claims: Record<string, unknown> = {};
    try {
      claims = decodeJwt(jwt) as Record<string, unknown>;
    } catch {
      /* leave empty */
    }
    base.perGpu.push({
      key,
      reportNonceMatch: claims["x-nvidia-gpu-attestation-report-nonce-match"],
      secboot: claims["secboot"],
      dbgstat: claims["dbgstat"],
      measres: claims["measres"],
    });
  }

  const issuerOk = /(^|\.)nvidia\.com$/i.test((() => {
    try {
      return new URL(base.issuer ?? "").hostname;
    } catch {
      return "";
    }
  })());

  base.verified =
    base.signatureVerified && base.overallResult && base.eatNonceMatches && issuerOk;
  return base;
}

// ---------------------------------------------------------------------------
// Measurement CONSISTENCY (drift detection) — explicitly NOT gate 3.
//
// Read this carefully: this is the dangerous-to-mislabel one. Pinning a captured
// measurement and comparing live values to it is NOT measurement provenance. The
// values below were CAPTURED from live production by independent observers
// (Conclave's own diagnostics + teep's internal/provider/chutes/policy.go, which
// documents them verbatim as "derived from captured production attestation data" —
// NOT reproduced from source). A match therefore proves multi-observer CONSISTENCY
// (the same fleet MRTD is seen by more than one party across time — rules out a
// value served uniquely to us), but it does NOT prove the firmware is the expected
// source build. Two observers can agree on a compromised-but-consistent image.
//
// Real gate 3 ("running the expected code") requires INDEPENDENT REPRODUCTION:
// build chutesai/sek8s from source, run Intel tdx-measure, derive MRTD/RTMR0-2,
// and compare. Until that lands, a green here MUST NOT flip gates.measurement or
// move any "verified enclave" claim. isProvenance is hard-coded false on purpose.
// ---------------------------------------------------------------------------

/** sek8s firmware (MRTD/OVMF) values CAPTURED — not reproduced — by ≥2 observers. */
export const KNOWN_SEK8S_MRTD: Record<string, string> = {
  ddc6efcdd2309e10837f8a7f64b71272b7ef003b129460410fe715bdfffec38c7c0c1686dddb2a23d4fd623d145e8455:
    "sek8s OVMF — observed by Conclave (live MiniMax) + teep (captured production). Cross-witness only.",
};

export type MeasurementConsistency = {
  /** MRTD is present in the captured cross-witness baseline. NOT provenance. */
  mrtdRecognized: boolean;
  mrtd: string;
  provenance: "captured-cross-witness" | "unknown";
  /** Hard-coded false: a captured-baseline match is NEVER measurement provenance. */
  isProvenance: false;
  note: string;
};

/**
 * Compare a live MRTD against the captured cross-witness baseline. Pure + isomorphic
 * so it relocates to the browser. Only MRTD is checked: RTMR0-2 vary by deployment
 * class and sek8s build (teep itself keeps them allow-fail), so a fleet-wide RTMR
 * pin would false-positive — they are surfaced elsewhere, not consistency-gated here.
 */
export function checkMeasurementConsistency(
  mrTd?: string,
  allow: Record<string, string> = KNOWN_SEK8S_MRTD,
): MeasurementConsistency {
  const v = (mrTd ?? "").toLowerCase();
  const known = !!v && Object.prototype.hasOwnProperty.call(allow, v);
  return {
    mrtdRecognized: known,
    mrtd: v,
    provenance: known ? "captured-cross-witness" : "unknown",
    isProvenance: false,
    note: known
      ? "MRTD matches a multi-observer CAPTURED baseline (Conclave live + teep). Consistency/drift signal only — NOT reproduced from source, so NOT gate-3 provenance."
      : "MRTD not in the captured baseline — drift, a new sek8s build, or a different deployment class. Investigate; do not assume compromise (and do not assume safety).",
  };
}
