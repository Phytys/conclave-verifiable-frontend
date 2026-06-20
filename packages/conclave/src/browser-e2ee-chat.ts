// @ts-expect-error Experimental JS scaffold is intentionally kept outside the TS build.
import { buildE2eeRequest, decryptE2eeResponse } from "../experimental/e2ee-transport.js";
import { verifyBrowserEvidence } from "./browser-attestation.js";
import { normalizeCompletion } from "../../../lib/normalize.js";

type E2eeModel = {
  id: string;
  label?: string;
  chuteId: string;
};

const BROWSER_E2EE_DEFAULT_MAX_TOKENS = 4096;

function browserE2eeSystemPrompt(): string {
  const today = new Date().toISOString().slice(0, 10);
  return `You are the Conclave assistant in a browser-verified E2EE private chat.

Answer clearly and specifically. Put the final answer in the message content field. Do not use extended hidden reasoning.

Private chat has no live web access. For current, time-sensitive, or source-dependent claims, say that verification requires Web Research.

If the user asks what model you are, who made you, or whether you are Claude/GPT/Gemini/etc., do not claim a vendor/model identity from your own text generation. Say: "I'm the Conclave assistant. The disclosure details show the backend model selected for this turn."

Privacy and honesty boundary:
If you lack current data, source access, or enough context, say so plainly. Do not invent specifics, numbers, dates, sources, citations, identities, or private facts.

Today is ${today}.`;
}

function withBrowserE2eeSystemPrompt(messages: Array<{ role: string; content: string }>) {
  if (messages.some((m) => m.role === "system")) return messages;
  return [{ role: "system", content: browserE2eeSystemPrompt() }, ...messages];
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomHex(bytes: number): string {
  const u8 = new Uint8Array(bytes);
  crypto.getRandomValues(u8);
  return bytesToHex(u8);
}

async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const input = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(input).set(bytes);
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
}

async function api(path: string, body?: unknown) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(userFacingApiError(data, res.status));
  return data;
}

function parseJsonish(value: unknown): any {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function userFacingApiError(data: any, status: number): string {
  const parsedError = parseJsonish(data?.error);
  const detail =
    (parsedError && typeof parsedError === "object" ? parsedError.detail : undefined) ??
    data?.detail ??
    (typeof parsedError === "string" ? parsedError : undefined);
  const message = String(detail || data?.error || `HTTP ${status}`);
  if (/maximum capacity|rate limit|rate_limited|too many requests/i.test(message)) {
    return "The selected E2EE enclave is at maximum capacity. Try again shortly or switch to another E2EE-capable model.";
  }
  return message;
}

function extractAssistantText(raw: any): string {
  const normalized = normalizeCompletion(raw);
  if (normalized.finalText) return normalized.finalText;
  const choice = raw?.choices?.[0];
  const msg = choice?.message ?? choice?.delta ?? {};
  if (normalized.reasoningText) {
    throw new Error("The encrypted model returned no final answer. Nothing was displayed. Please retry or switch models.");
  }
  const candidates = [
    msg.content,
    choice?.text,
    raw?.text,
    raw?.content,
    raw?.message,
    raw?.output_text,
  ];
  for (const v of candidates) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function buildVerificationExport(opts: {
  model: E2eeModel;
  evidenceNonce: string;
  invokeNonce: string;
  instance: any;
  evidence: any;
  verification: any;
  encryptedBlobB64: string;
  encryptedBlobSha256Hex: string;
}) {
  const gpuEvidence = opts.evidence.gpu_evidence ?? opts.evidence.gpuEvidence ?? [];
  return {
    schema: "conclave.e2ee.attestation.v1",
    generated_at: new Date().toISOString(),
    purpose:
      "Raw evidence for checking that this browser encrypted to an E2EE public key bound to Chutes TEE attestation evidence.",
    session: {
      model_id: opts.model.id,
      model_label: opts.model.label ?? opts.model.id,
      chute_id: opts.model.chuteId,
      instance_id: opts.instance.instance_id,
      transport: "browser_verified_e2ee",
      kem: "ML-KEM-768",
      kdf: "HKDF-SHA256",
      aead: "ChaCha20-Poly1305",
    },
    binding_formula: {
      status: "confirmed_by_chutes_style_external_verifier",
      source: "Chutes public tee-verification.md",
      byte_semantics:
        "Chutes documents SHA256 over UTF-8 bytes of attestation_nonce_hex followed immediately by e2e_pubkey_b64, with nonce first and no delimiter: hashlib.sha256((nonce + e2e_pubkey).encode()).hexdigest().lower().",
      report_data_layout:
        "Compare the 32-byte digest to bytes 0..31 of the 64-byte TDX report_data field, displayed as report_data_hex.slice(0, 64).",
      confirmation:
        "Confirmed on 2026-06-20 with a real Conclave receipt using dcap-qvl Intel TDX verification status=UpToDate and NVIDIA NRAS GPU attestation successful.",
    },
    raw_inputs: {
      attestation_nonce_hex: opts.evidenceNonce,
      e2e_pubkey_b64: opts.instance.e2e_pubkey,
      tdx_quote_b64: opts.evidence.quote,
      gpu_evidence: gpuEvidence,
      certificate_b64: opts.evidence.certificate ?? null,
    },
    quote_observed: {
      report_data_hex: opts.verification.tdx?.reportDataHex,
      report_data_prefix_hex: opts.verification.tdx?.reportDataPrefix,
      measurements: opts.verification.tdx?.measurements,
    },
    turn_binding: {
      invoke_nonce_token: opts.invokeNonce,
      encrypted_request_blob_b64: opts.encryptedBlobB64,
      encrypted_request_blob_sha256_hex: opts.encryptedBlobSha256Hex,
      encrypted_request_blob_size_bytes: base64ToBytes(opts.encryptedBlobB64).length,
      caveat:
        "This staples the exported evidence to the ciphertext Conclave relayed for this turn. It does not prove the served frontend did not also exfiltrate plaintext; that requires frontend provenance.",
    },
    external_verification: {
      chutes_tee_verification_docs:
        "https://github.com/chutesai/chutes-api/blob/main/docs/tee-verification.md",
      chutes_measurements_endpoint: "https://api.chutes.ai/servers/tee/measurements",
      copyable_commands_status: "enabled_after_successful_external_full_run",
    },
    conclave_observations_non_authoritative: {
      expected_report_data_hex: opts.verification.expectedReportData,
      tdx_signature_verified: !!opts.verification.gates?.dcapSignature,
      tcb_acceptable: !!opts.verification.gates?.tcbAcceptable,
      report_data_matches_nonce_and_pubkey: !!opts.verification.gates?.verifiedBinding,
      nvidia_gpu_evidence_verified: !!opts.verification.gates?.nvidiaGpu,
      measurement_consistency_checked: !!opts.verification.measurementConsistency?.matched,
      measurement_provenance_verified: false,
      transport_key_equality_guard_passed: true,
    },
  };
}

export async function runBrowserVerifiedE2eeChat(opts: {
  model: E2eeModel;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  temperature?: number;
  onStep?: (step: string, state: string) => void;
}) {
  if (!opts.model?.chuteId) throw new Error("Selected model has no Chutes chute_id.");

  opts.onStep?.("instance", "running");
  const instances = await api(`/api/e2ee/instances?chuteId=${encodeURIComponent(opts.model.chuteId)}`);
  const instance = (instances.instances || []).find((i: any) => i.e2e_pubkey && i.instance_id && i.nonces?.length);
  if (!instance) throw new Error("No E2EE-capable instance with pubkey + invoke nonce is currently available.");

  opts.onStep?.("evidence", "running");
  const evidenceNonce = randomHex(32);
  const evidence = await api("/api/e2ee/evidence", {
    chuteId: opts.model.chuteId,
    instanceId: instance.instance_id,
    nonce: evidenceNonce,
  });
  opts.onStep?.("verify", "verifying");
  const verification = await verifyBrowserEvidence({
    evidence,
    evidenceNonce,
    e2ePubkey: instance.e2e_pubkey,
    nrasUrl: "/api/e2ee/nras",
    nrasRequestExtra: { chuteId: opts.model.chuteId },
  });
  if (!verification.browserVerifiedHardwareBoundToKey) {
    throw new Error("Browser attestation did not verify hardware + key binding; refusing to encrypt.");
  }

  opts.onStep?.("binding", "done");
  const invokeNonce = String(instance.nonces?.[0] ?? "");
  if (!invokeNonce) throw new Error("No Chutes E2EE invoke nonce available.");

  const payload = {
    model: opts.model.chuteId,
    messages: withBrowserE2eeSystemPrompt(opts.messages),
    max_tokens: opts.maxTokens ?? BROWSER_E2EE_DEFAULT_MAX_TOKENS,
    temperature: opts.temperature ?? 0.3,
    stream: false,
  };
  const transportVerification = {
    overallVerified: true,
    transportBound: true,
    verifiedE2ePubkeyB64: instance.e2e_pubkey,
  };
  opts.onStep?.("encrypt", "running");
  const encrypted = await buildE2eeRequest({
    e2ePubkeyB64: instance.e2e_pubkey,
    payload,
    verification: transportVerification,
  });
  const encryptedBlobBytes = base64ToBytes(encrypted.blobB64);
  const encryptedBlobSha256Hex = await sha256BytesHex(encryptedBlobBytes);
  opts.onStep?.("model", "running");
  let relayed;
  try {
    relayed = await api("/api/e2ee/invoke", {
      chuteId: opts.model.chuteId,
      instanceId: instance.instance_id,
      nonce: invokeNonce,
      path: "/v1/chat/completions",
      stream: false,
      blobB64: encrypted.blobB64,
    });
  } catch (e: any) {
    e.browserVerification = verification;
    e.e2eeStage = "model";
    throw e;
  }
  let raw;
  let text;
  try {
    opts.onStep?.("decrypt", "running");
    raw = await decryptE2eeResponse({
      bodyB64: relayed.bodyB64,
      responseSecretKey: encrypted.responseSecretKey,
      verification: transportVerification,
    });
    opts.onStep?.("decrypt", "done");
    text = extractAssistantText(raw);
  } catch (e: any) {
    e.browserVerification = verification;
    e.e2eeStage = "decrypt";
    throw e;
  }
  return {
    ok: true,
    text,
    emptyTextDebug: text
      ? undefined
      : {
          rawKeys: raw && typeof raw === "object" ? Object.keys(raw) : [],
          choiceKeys: raw?.choices?.[0] ? Object.keys(raw.choices[0]) : [],
          messageKeys: raw?.choices?.[0]?.message ? Object.keys(raw.choices[0].message) : [],
        },
    raw,
    modelId: opts.model.id,
    modelLabel: opts.model.label ?? opts.model.id,
    chuteId: opts.model.chuteId,
    instanceId: instance.instance_id,
    evidenceNonce,
    invokeNonce,
    browserVerification: verification,
    verificationExport: buildVerificationExport({
      model: opts.model,
      evidenceNonce,
      invokeNonce,
      instance,
      evidence,
      verification,
      encryptedBlobB64: encrypted.blobB64,
      encryptedBlobSha256Hex,
    }),
  };
}

export async function runTransportSubstitutionSelfTest() {
  try {
    await buildE2eeRequest({
      e2ePubkeyB64: "Ag==",
      payload: { model: "self-test", messages: [] },
      verification: {
        overallVerified: true,
        transportBound: true,
        verifiedE2ePubkeyB64: "AQ==",
      },
    });
    return {
      ok: false,
      error: "Mismatched verified/encryption keys were accepted.",
    };
  } catch (e: any) {
    const message = e?.message || String(e);
    return {
      ok: /does not match the verified attestation key/.test(message),
      error: message,
    };
  }
}
