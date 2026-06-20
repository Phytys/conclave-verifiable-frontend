// ─────────────────────────────────────────────────────────────────────────────
// SCAFFOLDING ONLY — NOT WIRED, NOT VERIFIED, NOT SERVED TO BROWSERS.
//
// This file deliberately lives OUTSIDE packages/conclave/public/ so it is never
// fetchable from the live site and never appears in the shipped browser bundle.
// It is kept here only so the fail-closed unit test can import it and so Stage 3
// has a starting point. Do not move it back under public/ until it is real.
//
// What it is NOT (read before trusting or wiring this up):
//   * NOT verified against Chutes' actual e2ee wire protocol. The framing,
//     KEM/KDF/AEAD parameters, and report_data binding here are transcribed from
//     public docs/source and have not been confirmed interoperable end to end.
//   * NOT wired into the public chat path. The prompt still goes to Conclave over
//     HTTPS; this module encrypts nothing for real users.
//   * NOT a verified-attestation transport. There is no browser DCAP/GPU verifier
//     yet, so `overallVerified`/`transportBound` can never legitimately be true.
//
// Fail-closed contract: callers MUST pass a verification context whose
// `overallVerified` and `transportBound` are both true, or it throws. Admin
// diagnostics may pass `diagnosticOnly: true` to prove protocol interoperability
// against a live enclave WITHOUT earning any user-facing "verified" claim.
//
// Shipping the machinery of a guarantee implies the guarantee. Until Stage 3
// wires this to a real browser verifier and the active transport, treat the mere
// presence of these primitives as a claim we have not earned.
// ─────────────────────────────────────────────────────────────────────────────

const INFO_REQ = new TextEncoder().encode("e2e-req-v1");
const INFO_RESP = new TextEncoder().encode("e2e-resp-v1");
const MLKEM_CT_SIZE = 1088;
const TAG_SIZE = 16;

function b64ToBytes(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function bytesToB64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function gzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function hkdfSha256(sharedSecret, mlkemCt, info) {
  const material = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: mlkemCt.slice(0, 16),
      info,
    },
    material,
    256,
  );
  return new Uint8Array(bits);
}

async function noble() {
  const [{ ml_kem768 }, { chacha20poly1305 }] = await Promise.all([
    import("@noble/post-quantum/ml-kem.js"),
    import("@noble/ciphers/chacha.js"),
  ]);
  return { ml_kem768, chacha20poly1305 };
}

function requireVerifiedContext(context, diagnosticOnly = false) {
  if (diagnosticOnly) return;
  if (!context?.overallVerified || !context?.transportBound) {
    throw new Error("Browser E2EE transport is disabled until attestation is verified and bound to transport.");
  }
}

export async function buildE2eeRequest({ e2ePubkeyB64, payload, verification, diagnosticOnly = false }) {
  requireVerifiedContext(verification, diagnosticOnly);
  if (!diagnosticOnly && verification?.verifiedE2ePubkeyB64 !== e2ePubkeyB64) {
    throw new Error("Refusing to encrypt: E2EE public key does not match the verified attestation key.");
  }
  const { ml_kem768, chacha20poly1305 } = await noble();
  const responseKeys = ml_kem768.keygen();
  const { cipherText: mlkemCt, sharedSecret } = ml_kem768.encapsulate(b64ToBytes(e2ePubkeyB64));
  const key = await hkdfSha256(sharedSecret, mlkemCt, INFO_REQ);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const requestPayload = {
    ...payload,
    e2e_response_pk: bytesToB64(responseKeys.publicKey),
  };
  const compressed = await gzipBytes(new TextEncoder().encode(JSON.stringify(requestPayload)));
  const ctTag = chacha20poly1305(key, nonce).encrypt(compressed);
  return {
    blobB64: bytesToB64(concatBytes(mlkemCt, nonce, ctTag)),
    responseSecretKey: responseKeys.secretKey,
  };
}

export async function decryptE2eeResponse({ bodyB64, responseSecretKey, verification, diagnosticOnly = false }) {
  requireVerifiedContext(verification, diagnosticOnly);
  const { ml_kem768, chacha20poly1305 } = await noble();
  const body = b64ToBytes(bodyB64);
  const mlkemCt = body.slice(0, MLKEM_CT_SIZE);
  const nonce = body.slice(MLKEM_CT_SIZE, MLKEM_CT_SIZE + 12);
  const ctTag = body.slice(MLKEM_CT_SIZE + 12);
  if (ctTag.length <= TAG_SIZE) throw new Error("Encrypted response too short");
  const sharedSecret = ml_kem768.decapsulate(mlkemCt, responseSecretKey);
  const key = await hkdfSha256(sharedSecret, mlkemCt, INFO_RESP);
  const plaintext = chacha20poly1305(key, nonce).decrypt(ctTag);
  const decompressed = await gunzipBytes(plaintext);
  return JSON.parse(new TextDecoder().decode(decompressed));
}
