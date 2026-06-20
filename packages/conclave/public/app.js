/** Tao Conclave — plain TEE chat, streaming UI, local history only. */
import { resolveWebResearchOfferQuery, shouldAttachWebResearchOffer } from "./query-finalization.js";

const $ = (sel) => document.querySelector(sel);
const PRIVACY_STATUS = "Private";

const DB_NAME = "conclave";
const DB_VERSION = 1;
const SAVE_KEY = "conclave_save_history";
const PASSPHRASE_KEY = "conclave_passphrase";
const PILOT_TOKEN_KEY = "conclave_pilot_token";
const MAX_HISTORY_WEB_ANSWER_APPROX_CHARS = 2000;
const NEEDS_WEB_RESEARCH_MARKER_RE = /^\s*\[needs_web_research:current_data_required\]\s*/i;

const NEVER_SUGGEST_SEARCH_KEY = "conclave_never_suggest_search";

let config = {};
let selectedModelIds = [];
let selectedTransport = "tee";
let webTouched = false;
let modelSearch = "";
let currentChatId = null;
let chatMessages = [];
let timerHandle = null;
let searchConfirmResolve = null;
let skipSearchConfirmForSession = false;

function saveHistoryEnabled() {
  return localStorage.getItem(SAVE_KEY) === "true";
}

function setStatus(state, text) {
  const el = $("#statusLine");
  el.className = `status-line ${state}`;
  el.textContent = text ?? PRIVACY_STATUS;
}

function pilotHeaders(base = {}) {
  const token = localStorage.getItem(PILOT_TOKEN_KEY)?.trim();
  return token ? { ...base, "X-Conclave-Pilot": token } : base;
}

function invitationStatusText() {
  return localStorage.getItem(PILOT_TOKEN_KEY)?.trim()
    ? "An invitation is saved on this browser."
    : "No invitation is saved on this browser.";
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: pilotHeaders(body ? { "content-type": "application/json" } : {}),
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("chats")) db.createObjectStore("chats", { keyPath: "id" });
      if (!db.objectStoreNames.contains("feedback")) db.createObjectStore("feedback", { keyPath: "id", autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(store, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
  });
}

async function dbGetAll(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbClear(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).clear();
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
  });
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

function formatMs(ms) {
  if (!ms) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatElapsed(startedAt) {
  if (!startedAt) return "0:00";
  const s = Math.floor((Date.now() - startedAt) / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

function renderMarkdown(text) {
  if (!text) return "";
  text = String(text).replace(NEEDS_WEB_RESEARCH_MARKER_RE, "").trimStart();
  if (typeof marked !== "undefined") {
    try {
      return marked.parse(text, { breaks: true, gfm: true });
    } catch {
      /* fall through */
    }
  }
  return escapeHtml(text).replace(/\n/g, "<br>");
}

function neverSuggestSearch() {
  return localStorage.getItem(NEVER_SUGGEST_SEARCH_KEY) === "true";
}

function setNeverSuggestSearch(on) {
  localStorage.setItem(NEVER_SUGGEST_SEARCH_KEY, on ? "true" : "false");
  updatePrivacyNote();
}

function confirmedBraveQueryForTurn(turn) {
  const q = turn.search?.query || turn.search?.queries?.[0]?.query;
  return typeof q === "string" ? q.trim() : "";
}

function proposedQueryForTurn(turn) {
  const router = turn.search?.router;
  const confirmedBrave = confirmedBraveQueryForTurn(turn);
  const resolution = resolveWebResearchOfferQuery({
    modelDraft: turn.draftedSearchQuery || turn.reply?.proposedWebResearchQuery,
    confirmedBraveQuery: confirmedBrave,
    routerProposedQuery: router?.proposedQuery,
    searchProposedQuery: turn.search?.proposedQuery,
    webBoundaryCrossed: turn.search?.webBoundaryCrossed,
    needsWebResearch: turn.reply?.needsWebResearch,
    userMessage: turn.user,
  });
  return resolution?.outcome === "query" ? resolution.query : "";
}

function turnSearchOfferActive(turn) {
  const router = turn.search?.router;
  const searchSuggested = router?.action === "search";
  const needsWeb = !!turn.reply?.needsWebResearch;
  const boundaryStayedPrivate = !turn.search?.webBoundaryCrossed && !turn.search?.braveQuerySent;
  return (searchSuggested || needsWeb) && boundaryStayedPrivate && !!proposedQueryForTurn(turn);
}

function renderReformulationOffer(turn, turnIndex) {
  const offer = turn.search?.reformulationOffer;
  if (!offer?.proposedQuery || turn.search?.reformulationUsed) return "";
  return `<p class="search-note">The results did not establish an answer. You can search again with a refined query.</p><p class="search-note"><button type="button" class="secondary reformulation-offer-btn" data-turn-index="${turnIndex}">Search with refined query</button></p>`;
}

function renderSearchOffer(turn, turnIndex) {
  const router = turn.search?.router;
  const proposedQuery = proposedQueryForTurn(turn);
  const searchSuggested = router?.action === "search";
  const needsWeb = !!turn.reply?.needsWebResearch;
  const boundaryStayedPrivate = !turn.search?.webBoundaryCrossed && !turn.search?.braveQuerySent;
  if ((!searchSuggested && !needsWeb) || !boundaryStayedPrivate || !proposedQuery) return "";
  const declined = !!turn.search?.searchDeclined;
  const note = declined
    ? "<p class=\"search-note\">Search cancelled — private answer only. Nothing was sent to the web.</p>"
    : needsWeb && !searchSuggested
      ? "<p class=\"search-note\">This needs current web sources. You can search when you're ready.</p>"
      : "";
  return `${note}<p class="search-note"><button type="button" class="secondary search-offer-btn" data-turn-index="${turnIndex}">Search the web for this</button></p>`;
}

function transportLabel(mode) {
  return mode === "e2ee" ? "Verified E2EE Beta" : "TEE";
}

function primaryResultForTurn(turn) {
  if (turn?.reply) return turn.reply;
  if (turn?.consensus && !turn.consensus.failed) return turn.consensus;
  if (Array.isArray(turn?.results)) return turn.results.find((r) => r && !r.failed) || turn.results[0];
  return null;
}

function turnModelLabel(turn, result) {
  const models = Array.isArray(turn?.models) ? turn.models : [];
  if (turn?.search?.webSynthesisSucceeded && models.length === 1) return modelLabel(models[0]);
  if (result?.modelId) return modelLabel(result.modelId);
  if (models.length === 1) return modelLabel(models[0]);
  if (models.length > 1) return `${models.length} models`;
  return "Model";
}

function renderTurnFooter(turn) {
  if (!turn || turn.pending) return "";
  const result = primaryResultForTurn(turn);
  const resolvedTransport = turn.resolvedTransport || turn.transport || result?.transport || "tee";
  const selectedTransport = turn.selectedTransport || turn.transport || resolvedTransport;
  const model = turnModelLabel(turn, result);
  const latency = formatMs(turn.elapsedMs || result?.latencyMs);
  const braveQuerySent = !!(turn.search?.braveQuerySent || turn.search?.webBoundaryCrossed || turn.search?.attempted);
  const webSourcesRetrieved = !!(
    turn.search?.webSourcesRetrieved ||
    (turn.search?.performed && Array.isArray(turn.search?.results) && turn.search.results.length)
  );
  const webSynthesisSucceeded = !!(
    turn.search?.webSynthesisSucceeded ||
    (turn.search?.performed && webSourcesRetrieved)
  );
  const searchUnavailable = !!(turn.search?.requested && braveQuerySent && !webSourcesRetrieved);
  const searchQuota = !!turn.search?.quotaExceeded;
  const summary = webSynthesisSucceeded
    ? `Web · ${model}${latency ? ` · ${latency}` : ""}`
    : searchUnavailable
      ? `Web attempted · no usable sources${latency ? ` · ${latency}` : ""}`
      : searchQuota
        ? "Web Research limit reached · private chat still open"
        : `Private · ${transportLabel(resolvedTransport)} · ${model}${latency ? ` · ${latency}` : ""}`;
  const sources = Array.isArray(turn.search?.results) && turn.search.results.length
    ? `<li>Sources: <ul>${turn.search.results
        .map(
          (r) =>
            `<li><a href="${escapeAttr(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.title || r.url)}</a></li>`,
        )
        .join("")}</ul></li>`
    : "";
  const query = turn.search?.query
    ? `<li>Brave query: <code>${escapeHtml(turn.search.query)}</code></li>`
    : "";
  const requested =
    Array.isArray(turn.requestedModels) &&
    turn.requestedModels[0] &&
    result?.modelId &&
    turn.requestedModels[0] !== result.modelId &&
    (webSynthesisSucceeded || turn.fallbackUsed || turn.routingChanged)
      ? `<li>Chat model selected: ${escapeHtml(modelLabel(turn.requestedModels[0]))}</li>`
      : "";
  const reason = turn.transportChangeReason
    ? `<li>Reason: ${escapeHtml(turn.transportChangeReason === "web_research_synthesis_tee_only" ? "Web Research synthesis is TEE-only for now." : turn.transportChangeReason)}</li>`
    : "";
  return `
    <details class="turn-footer">
      <summary>${escapeHtml(summary)}</summary>
      <ul>
        <li>Model: ${escapeHtml(result?.modelId || turn.models?.[0] || "—")}</li>
        ${requested}
        <li>Selected transport: ${escapeHtml(transportLabel(selectedTransport))}</li>
        <li>Resolved transport: ${escapeHtml(transportLabel(resolvedTransport))}</li>
        ${reason}
        ${braveQuerySent ? "<li>Web boundary: query sent to Brave</li>" : ""}
        ${searchUnavailable ? "<li>Sources: no usable live sources were retrieved, so no web-sourced answer was produced.</li>" : ""}
        ${searchQuota ? "<li>Web boundary: no query was sent to Brave because the daily Web Research limit was reached.</li>" : ""}
        ${query}
        <li>Client attestation: ${escapeHtml(result?.attestationVerified ? "verified by client" : "not verified in browser")}</li>
        <li>Server storage: none</li>
        <li>Retries: ${escapeHtml(result?.retryCount ?? 0)}</li>
        <li>Latency: ${escapeHtml((turn.elapsedMs || result?.latencyMs) ?? "—")} ms</li>
        ${sources}
      </ul>
    </details>`;
}

function renderE2eeProof(turn, turnIndex) {
  const v = turn.browserVerification;
  if (turn.resolvedTransport !== "e2ee" || !v) return "";
  const ok = (x) => (x ? "passed" : "not passed");
  const exportAvailable = !!turn.verificationExport;
  return `<details class="proof-panel">
    <summary>Verify this E2EE turn</summary>
    <p class="proof-intro">Your browser checked the hardware proof, encrypted locally, and Conclave relayed ciphertext. You do not have to trust this panel: copy the raw evidence and verify it outside Conclave.</p>
    <ul class="proof-simple">
      <li><strong>Browser encryption:</strong> done locally with ML-KEM-768 + ChaCha20-Poly1305.</li>
      <li><strong>Hardware evidence:</strong> Intel TDX ${ok(v.gates?.dcapSignature)}; NVIDIA GPU evidence ${ok(v.gates?.nvidiaGpu)}.</li>
      <li><strong>Key binding:</strong> ${ok(v.gates?.verifiedBinding && v.gpu?.eatNonceMatches)} — the encrypted transport key matched the attested key.</li>
      <li><strong>Software measurements:</strong> consistency-checked, not source-proven (${escapeHtml(v.measurementConsistency?.provenance || "unknown")}).</li>
      <li><strong>Honest limit:</strong> this does not prove the frontend bundle itself was honest; that needs published bundle/source provenance.</li>
    </ul>
    <details class="proof-expert">
      <summary>Expert evidence</summary>
      <p>The export contains raw quote/GPU evidence, nonce, public key, observed measurements, and a hash of the ciphertext sent for this turn. Conclave's conclusions are marked non-authoritative.</p>
      <div class="proof-actions">
        <button type="button" class="secondary e2ee-proof-copy-btn" data-turn-index="${turnIndex}" ${exportAvailable ? "" : "disabled"}>Copy raw evidence JSON</button>
        <a class="secondary proof-link" href="/verify.html" target="_blank" rel="noopener noreferrer">Open receipt checker</a>
        <a class="secondary proof-link" href="https://github.com/chutesai/chutes-api/blob/main/docs/tee-verification.md" target="_blank" rel="noopener noreferrer">Open Chutes verifier docs</a>
      </div>
      <p class="proof-caveat">The binding formula has been confirmed with an external Chutes-style verifier run. Frontend source provenance still depends on comparing this build's hashes against the public verification repo/release.</p>
    </details>
  </details>`;
}

function mindStateLabel(state) {
  switch (state) {
    case "queued": return "Queued";
    case "verifying": return "Verifying enclave + encrypting…";
    case "running": return "Connecting to TEE…";
    case "reasoning": return "Reasoning internally…";
    case "streaming": return "Writing answer…";
    case "done": return "Complete";
    case "failed": return "Failed";
    default: return state;
  }
}

function renderProgressPanel(turn) {
  const p = turn.progress;
  if (!p) return `<div class="msg-assistant working">Starting…</div>`;

  let rows = "";
  if (p.steps?.length) {
    rows += p.steps
      .map((s) => `<li class="prog-row state-${s.state || "queued"}"><span class="prog-name">${escapeHtml(s.label)}</span><span class="prog-status">${mindStateLabel(s.state || "queued")}</span></li>`)
      .join("");
  }
  if (p.single && !p.steps?.length) {
    rows += `<li class="prog-row state-${p.single.state}"><span class="prog-name">${escapeHtml(p.single.label)}</span><span class="prog-status">${mindStateLabel(p.single.state)}</span></li>`;
  }
  if (p.minds?.length) {
    rows += p.minds
      .map(
        (m) =>
          `<li class="prog-row state-${m.state}"><span class="prog-name">${escapeHtml(m.label)}</span><span class="prog-status">${mindStateLabel(m.state)}${m.state === "streaming" ? '<span class="pulse-dot"></span>' : ""}</span></li>`,
      )
      .join("");
  }
  if (p.consensus) {
    rows += `<li class="prog-row state-${p.consensus.state} consensus-row"><span class="prog-name">${escapeHtml(p.consensus.label)}</span><span class="prog-status">${mindStateLabel(p.consensus.state)}</span></li>`;
  }

  let live = "";
  if (p.single?.text && p.single.state !== "done") {
    live = `<div class="live-stream md-body">${renderMarkdown(p.single.text)}</div>`;
  } else if (p.consensus?.text && p.consensus.state !== "done") {
    live = `<div class="live-stream consensus-live md-body">${renderMarkdown(p.consensus.text)}</div>`;
  } else {
    const streamingMind = p.minds?.find((m) => m.state === "streaming" && m.text);
    if (streamingMind) {
      live = `<div class="live-stream md-body"><strong>${escapeHtml(streamingMind.label)}</strong>${renderMarkdown(streamingMind.text)}</div>`;
    }
  }

  const phaseLabel =
    p.phase === "search"
      ? "Searching the web…"
      : p.phase === "browser_e2ee"
        ? "Browser-verified E2EE…"
      : p.phase === "consensus"
      ? "Synthesizing consensus…"
      : p.phase === "minds"
        ? `${p.minds?.filter((m) => m.state === "done").length || 0}/${p.minds?.length || 0} minds complete`
        : p.single
          ? "Single mind"
          : "Working…";

  return `
    <div class="msg-assistant progress-panel">
      <div class="progress-head">
        <span class="progress-phase">${escapeHtml(phaseLabel)}</span>
        <span class="progress-elapsed">${formatElapsed(p.startedAt)} elapsed</span>
      </div>
      <ul class="progress-list">${rows}</ul>
      ${live}
    </div>`;
}

function setE2eeProgress(turn, key, state) {
  const steps = turn.progress?.steps;
  if (!steps) return;
  const idx = steps.findIndex((s) => s.key === key);
  if (idx < 0) return;
  steps[idx].state = state;
  for (let i = 0; i < idx; i++) {
    if (steps[i].state !== "failed") steps[i].state = "done";
  }
  if (turn.progress?.single) {
    const active = steps.find((s) => s.state === "running" || s.state === "verifying");
    turn.progress.single.state = active?.state || state;
  }
  renderConversation();
}

function renderMindCard(r, idx, open = false) {
  const failed = r.failed || r.transportFailed;
  const interrupted = r.interrupted || r.partial;
  const interruptedNote = interrupted
    ? `<p class="search-note">Response interrupted after partial output. Here's what arrived; retry to continue or switch models.</p>`
    : "";
  const preview = failed
    ? `${escapeHtml(r.modelLabel)}: ${escapeHtml(r.failureReason || "no usable response")}`
    : escapeHtml((r.text || "").slice(0, 80));
  const body = failed
    ? `<p class="error">${escapeHtml(r.failureReason || "failed")}</p>`
    : `${interruptedNote}<div class="md-body">${renderMarkdown(r.text)}</div>`;
  return `
    <article class="mind-card ${open ? "open" : ""} ${failed ? "failed" : ""} ${interrupted ? "interrupted" : ""}" data-idx="${idx}">
      <div class="mind-header" onclick="this.parentElement.classList.toggle('open')">
        <span>${escapeHtml(r.modelLabel)}</span>
        <span class="mind-meta">${formatMs(r.latencyMs)}${r.retryCount ? ` · ${r.retryCount} retry` : ""}</span>
      </div>
      <div class="mind-preview">${preview}</div>
      <div class="mind-body">${body}</div>
    </article>`;
}

// The per-answer tier chip renders the tier the ROUTER returned for this request
// (turn.tier), not the composer's prediction — so what you see on the answer is
// what the request was actually served at.
function renderTurnTier(turn) {
  const tier = turn.tier;
  if (!tier || !tier.label) return "";
  const cls = tier.private === false ? "tier-chip not-private" : "tier-chip";
  let label = tier.label;
  if (turn.search?.webSynthesisSucceeded && turn.resolvedTransport) {
    const synthesisModel =
      Array.isArray(turn.models) && turn.models.length === 1
        ? ` · ${modelLabel(turn.models[0])}`
        : Array.isArray(turn.models) && turn.models.length > 1
          ? ` · ${turn.models.length} models`
          : "";
    label = `${tier.label}${synthesisModel}`;
  }
  const change = turn.transportChanged ? " Selected transport changed for this turn." : "";
  return `<span class="${cls}" title="${escapeAttr((tier.detail || "") + change)}">${escapeHtml(label)}</span>`;
}

function renderSources(search) {
  if (!search || !search.requested) return "";
  if (search.blocked) return "";
  const queries =
    Array.isArray(search.queries) && search.queries.length
      ? search.queries
      : search.query
        ? [{ query: search.query, source: "user-verbatim", confirmed: true }]
        : [];
  const queryBlock = queries.length
    ? `<div class="search-query"><span>${queries.length === 1 ? "Query sent to Brave" : "Queries sent to Brave"}</span>${queries
        .map((q, i) => `<code>${queries.length > 1 ? `${i + 1}. ` : ""}${escapeHtml(q.query || "")}</code>`)
        .join("")}</div>`
    : "";
  const routing = search.routing;
  const routingBlock = routing?.synthesisModels?.length
    ? `<p class="search-route">Search synthesis: ${routing.synthesisModels.map((id) => escapeHtml(modelLabel(id))).join(" · ")}${routing.changed ? ` <span>${escapeHtml(routing.reason || "")}</span>` : ""}</p>`
    : "";
  // Requested but the server had no key: it stayed private and did not search.
  if (!search.available) {
    return `${queryBlock}${routingBlock}<p class="search-note">Web research was requested, but it is unavailable right now${search.error ? `: ${escapeHtml(search.error)}` : ""}.</p>`;
  }
  if ((search.webSourcesRetrieved || search.performed) && search.results?.length) {
    const items = search.results
      .map(
        (r) =>
          `<li><a href="${escapeAttr(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.title || r.url)}</a></li>`,
      )
      .join("");
    const count = search.resultCount ?? search.results.length;
    const synthesisNote = search.webSynthesisSucceeded
      ? "answer synthesis used the search-qualified model path."
      : "answer synthesis did not complete cleanly; any visible answer is partial.";
    return `${queryBlock}${routingBlock}<details class="sources" open><summary>Web-exposed turn · ${count} source${count === 1 ? "" : "s"} from ${escapeHtml(search.provider || "Brave")}</summary><p class="source-note">This turn is not private. The query above left to Brave; ${synthesisNote}</p><ul>${items}</ul></details>`;
  }
  // Requested + available but nothing usable: fail closed — never pass off a
  // model-only answer as cited web results. Say so plainly.
  if (search.braveQuerySent || search.webBoundaryCrossed || search.attempted) {
    return `${queryBlock}${routingBlock}<p class="search-note">The query was sent to Brave, but no usable sources were returned${search.error ? ` (${escapeHtml(search.error)})` : ""}. I will not present this as a web-sourced answer.</p>`;
  }
  return `${queryBlock}${routingBlock}<p class="search-note">I did not send this query to Brave.</p>`;
}

function renderTurnMeta(turn) {
  const chip = renderTurnTier(turn);
  const sources = "";
  if (!chip && !sources) return "";
  return `<div class="turn-meta">${chip}${sources}</div>`;
}

function renderTurn(turn) {
  const user = `<div class="msg-user">${escapeHtml(turn.user)}</div>`;
  let assistant = "";
  if (turn.pending) {
    assistant = renderProgressPanel(turn);
  } else if (turn.error) {
    assistant = `<div class="msg-assistant"><p class="error">${escapeHtml(turn.error)}</p>${renderTurnFooter(turn)}</div>`;
  } else if (turn.minds === 1 && turn.reply) {
    const failed = turn.reply.failed || turn.reply.transportFailed;
    const interrupted = turn.reply.interrupted || turn.reply.partial;
    const interruptedNote = interrupted
      ? `<p class="search-note">Response interrupted after partial output. Here's what arrived; retry to continue or switch models.</p>`
      : "";
    const webResearchNudge = renderSearchOffer(turn, chatMessages.indexOf(turn));
    const reformulationNudge =
      turn.search?.webBoundaryCrossed && !turn.reply?.needsWebResearch
        ? renderReformulationOffer(turn, chatMessages.indexOf(turn))
        : "";
    assistant = `<div class="msg-assistant">
      <div class="single-reply md-body">${failed ? `<p class="error">${escapeHtml(turn.reply.failureReason || "failed")}</p>` : `${interruptedNote}${renderMarkdown(turn.reply.text)}${webResearchNudge}${reformulationNudge}`}</div>
      ${renderE2eeProof(turn, chatMessages.indexOf(turn))}
      ${renderTurnFooter(turn)}
    </div>`;
  } else {
    let block = "";
    if (turn.consensus && !turn.consensus.failed) {
      block += `<div class="consensus-block"><h3>Consensus</h3><div class="consensus-text md-body">${renderMarkdown(turn.consensus.text)}</div></div>`;
    } else if (turn.consensus?.failed) {
      block += `<div class="consensus-block failed"><h3>Consensus failed</h3><p class="error">${escapeHtml(turn.consensus.failureReason || "failed")}</p></div>`;
    }
    block += (turn.results || []).map((r, i) => renderMindCard(r, i, i === 0)).join("");
    block += renderTurnFooter(turn);
    assistant = `<div class="msg-assistant">${block}</div>`;
  }
  return user + assistant;
}

function renderConversation() {
  $("#app")?.classList.toggle("has-chat", chatMessages.length > 0);
  $("#conversation").innerHTML = chatMessages.map(renderTurn).join("");
  $("#conversation").querySelectorAll(".e2ee-proof-copy-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number.parseInt(btn.dataset.turnIndex ?? "", 10);
      if (Number.isFinite(idx)) copyE2eeProofExport(idx);
    });
  });
  $("#conversation").querySelectorAll(".search-offer-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number.parseInt(btn.dataset.turnIndex ?? "", 10);
      if (Number.isFinite(idx)) retryWebSearchForTurn(idx);
    });
  });
  $("#conversation").querySelectorAll(".reformulation-offer-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number.parseInt(btn.dataset.turnIndex ?? "", 10);
      if (Number.isFinite(idx)) retryReformulationSearchForTurn(idx);
    });
  });
  const conv = $("#conversation");
  conv.scrollTop = conv.scrollHeight;
}

async function copyE2eeProofExport(turnIndex) {
  const proof = chatMessages[turnIndex]?.verificationExport;
  if (!proof) {
    setStatus("error", "No raw E2EE evidence is available for this turn.");
    return;
  }
  try {
    await navigator.clipboard.writeText(JSON.stringify(proof, null, 2));
    setStatus("idle", "Raw E2EE evidence copied. Verify it outside Conclave for independent proof.");
  } catch (e) {
    setStatus("error", `Could not copy evidence: ${e.message || e}`);
  }
}

function startProgressTimer(turn) {
  stopProgressTimer();
  timerHandle = setInterval(() => {
    if (!turn.pending) {
      stopProgressTimer();
      return;
    }
    renderConversation();
  }, 1000);
}

function stopProgressTimer() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
}

function modelLabel(id) {
  return config.roomModels?.find((m) => m.id === id)?.label ?? id;
}

function modelMeta(id) {
  return config.roomModels?.find((m) => m.id === id);
}

function selectedTransportLabel() {
  return selectedTransport === "e2ee" ? "Verified E2EE Beta" : "TEE";
}

function selectedModeLabel() {
  return selectedTransport === "e2ee" ? "Verified E2EE Beta" : "Private TEE";
}

function updateModelHint() {
  const n = selectedModelIds.length;
  const el = $("#modelHint");
  if (!el) return;
  if (n === 0) {
    el.textContent = "No eligible models";
    return;
  }
  el.textContent = `${modelLabel(selectedModelIds[0])} · ${selectedModeLabel()}`;
}

function updatePrivacyNote() {
  const note = $("#privacyModeNote");
  const summary = $("#privacyModeSummary");
  const body = $("#privacyModeBody");
  if (!note) return;
  if (summary) summary.textContent = selectedTransport === "e2ee" ? "What Verified E2EE Beta does" : "Mode details";
  if (selectedTransport === "e2ee") {
    if (body) body.textContent = "Your browser verifies hardware, encrypts locally, and Conclave relays ciphertext only. Web Search is off in this mode.";
    return;
  }
  if (neverSuggestSearch() || !config.search?.enabled) {
    if (body) body.textContent = "Private chat only — web search suggestions are off.";
  } else {
    if (body) body.textContent = "If your question needs current web data, we'll ask before anything leaves.";
  }
}

function updateTierChip() {
  const tier = predictedTier() || { label: "Confidential TEE", detail: "", private: true };
  const chip = $("#tierChip");
  if (chip) {
    chip.textContent = "Private";
    chip.title = tier.detail || "";
    chip.classList.toggle("not-private", false);
  }
  updatePrivacyNote();
}

function updateSearchUI() {
  const btn = $("#searchToggle");
  if (btn) btn.hidden = true;
}

function predictedTier() {
  const t = config.tiers || {};
  return t.teeNoSearch;
}

function updateWebTouchedChip() {
  // Web use is shown per answer footer; no session-level chip in MVP core.
}

function updateTransportUI() {
  const e2ee = config.transports?.e2ee || {};
  const e2eeBtn = $("#transportE2ee");
  const teeBtn = $("#transportTee");
  teeBtn?.classList.toggle("active", selectedTransport === "tee");
  teeBtn?.setAttribute("aria-pressed", selectedTransport === "tee" ? "true" : "false");
  e2eeBtn?.classList.toggle("active", selectedTransport === "e2ee");
  e2eeBtn?.setAttribute("aria-pressed", selectedTransport === "e2ee" ? "true" : "false");
  if (e2eeBtn) {
    e2eeBtn.hidden = !e2ee.enabled;
    e2eeBtn.disabled = !e2ee.enabled;
    e2eeBtn.title = e2ee.detail || "";
  }
  reconcileSelectedModels();
  updateSearchUI();
  updateTierChip();
  updateModelHint();
  buildModelPicker();
}

function setTransport(mode) {
  if (mode === "e2ee" && !config.transports?.e2ee?.enabled) return;
  const before = [...selectedModelIds];
  selectedTransport = mode === "e2ee" ? "e2ee" : "tee";
  if (selectedTransport === "e2ee") {
    const e2eeDefault = resolveDefaultModelId();
    if (e2eeDefault) selectedModelIds = [e2eeDefault];
  }
  updateTransportUI();
  announceModelSwitch(before);
}

function closeSearchConfirm(confirmed) {
  const dialog = $("#searchConfirmDialog");
  if (dialog?.open) dialog.close();
  const resolve = searchConfirmResolve;
  searchConfirmResolve = null;
  resolve?.(confirmed);
}

function confirmWebSearch(query, opts = {}) {
  const mustConfirm = opts.confirmationRequired || opts.queryUsesContext || opts.queryDiffersFromRawUserText;
  if (skipSearchConfirmForSession && !mustConfirm) return Promise.resolve(query);
  const dialog = $("#searchConfirmDialog");
  if (!dialog) return Promise.resolve(window.confirm(`Send this query to Brave Search?\n\n${query}`) ? query : null);
  const title = dialog.querySelector("h2");
  if (title) title.textContent = "Search the web?";
  const preview = $("#searchQueryPreview");
  preview.value = query;
  const skip = $("#skipSearchConfirmSession");
  if (skip) skip.checked = false;
  if (searchConfirmResolve) closeSearchConfirm(null);
  return new Promise((resolve) => {
    searchConfirmResolve = (confirmed) => {
      if (!confirmed) {
        resolve(null);
        return;
      }
      const edited = $("#searchQueryPreview")?.value.trim();
      if (!edited) {
        resolve(null);
        return;
      }
      if (!mustConfirm && $("#skipSearchConfirmSession")?.checked) skipSearchConfirmForSession = true;
      resolve(edited);
    };
    dialog.showModal();
    preview?.focus();
    preview?.select();
  });
}

function toggleModel(id) {
  selectedModelIds = [id];
  buildModelPicker();
  closeModelSheet();
}

function slotBadges(m) {
  const slots = new Set(m.slots || []);
  const out = [];
  if (m.recommended) out.push("Recommended");
  // "Fast" reflects a measured capability (plain TEE pass, p50 <= 6s), never the default seed:
  // a slow model picked as default must not be mislabeled fast.
  if (slots.has("fast")) out.push("Fast");
  else if (slots.has("deeper")) out.push("Best · slower");
  else out.push("Balanced");
  if (m.webResearch) out.push("Web");
  out.push("Private");
  out.push("TEE");
  if (m.e2ee) {
    const usable = m.e2eeCapacity?.usableInstances;
    out.push(usable != null ? `E2EE beta · ${usable} live` : "E2EE beta");
  }
  return out;
}

function capabilityTitle(m) {
  return m.e2ee ? `${m.label} supports private TEE and E2EE beta.` : `${m.label} runs on private TEE.`;
}

function modelRole(m) {
  const slots = new Set(m.slots || []);
  if (selectedModelIds.includes(m.id)) return "selected";
  if (slots.has("fast")) return "fast";
  if (slots.has("deeper") || slots.has("consensus") || m.webResearch) return "deeper";
  return "advanced";
}

function modelEligibleForMode(m) {
  if (selectedTransport === "e2ee") return !!m.e2ee;
  return !!m.tee;
}

function routableModelsForMode() {
  return eligibleModelsForMode().filter((m) => m.routable !== false);
}

function eligibleModelsForMode() {
  return (config.roomModels || []).filter(modelEligibleForMode);
}

function defaultModelCandidates() {
  const defaults = config.defaults || {};
  if (selectedTransport === "e2ee") return [defaults.e2ee, defaults.fast, defaults.tee, config.defaultModel].filter(Boolean);
  return [defaults.fast, defaults.tee, config.defaultModel].filter(Boolean);
}

function resolveDefaultModelId() {
  const eligible = eligibleModelsForMode();
  const routable = routableModelsForMode();
  const pickFrom = routable.length ? routable : eligible;
  const eligibleIds = new Set(pickFrom.map((m) => m.id));
  for (const id of defaultModelCandidates()) {
    if (eligibleIds.has(id)) return id;
  }
  const recommended = pickFrom.find((m) => m.recommended);
  return recommended?.id || pickFrom[0]?.id || eligible[0]?.id || null;
}

function defaultForCurrentMode() {
  return resolveDefaultModelId();
}

function reconcileSelectedModels() {
  const eligibleIds = new Set(eligibleModelsForMode().map((m) => m.id));
  const kept = selectedModelIds.filter((id) => eligibleIds.has(id));
  if (kept.length) {
    selectedModelIds = kept;
    return;
  }
  const fallback = resolveDefaultModelId();
  selectedModelIds = fallback ? [fallback] : [];
}

function announceModelSwitch(before) {
  if (!before.length || before.join(",") === selectedModelIds.join(",")) return;
  const selected = selectedModelIds[0] ? modelLabel(selectedModelIds[0]) : "No model";
  const previous = before[0] ? modelLabel(before[0]) : "the selected model";
  setStatus("idle", `Using ${selected} for private chat.`);
}

function renderModelRow(m) {
  const active = selectedModelIds.includes(m.id);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `model-row${active ? " active" : ""}${m.recommended ? " recommended" : ""}${m.routable === false ? " unroutable" : ""}`;
  btn.dataset.id = m.id;
  btn.setAttribute("role", "option");
  btn.setAttribute("aria-selected", active ? "true" : "false");
  btn.title = capabilityTitle(m);
  const badges = slotBadges(m);
  btn.innerHTML = `
    <span class="model-row-main">
      <span class="model-row-title">${escapeHtml(m.label)}</span>
    </span>
    <span class="model-row-badges">${badges.map((b) => `<span>${escapeHtml(b)}</span>`).join("")}</span>`;
  btn.addEventListener("click", () => toggleModel(m.id));
  return btn;
}

function buildModelPicker() {
  const el = $("#modelPicker");
  if (!el) return;
  el.innerHTML = "";
  const intro = $("#modelSheetIntro");
  if (intro) intro.textContent = "Pick one private model for chat.";
  const query = modelSearch.trim().toLowerCase();
  const models = eligibleModelsForMode().filter((m) => {
    if (!query) return true;
    return `${m.label} ${m.id}`.toLowerCase().includes(query);
  });
  const ordered = [
    ...models.filter((m) => modelRole(m) === "selected"),
    ...models.filter((m) => modelRole(m) === "fast"),
    ...models.filter((m) => modelRole(m) === "deeper"),
    ...models.filter((m) => modelRole(m) === "advanced"),
  ];
  for (const m of ordered) el.appendChild(renderModelRow(m));
  if (!models.length) {
    el.innerHTML = `<p class='muted model-empty'>No confidential TEE models are available right now.</p>`;
  }
  updateModelHint();
}

async function saveCurrentChat() {
  if (!saveHistoryEnabled() || !currentChatId) return;
  await dbPut("chats", {
    id: currentChatId,
    updatedAt: new Date().toISOString(),
    messages: chatMessages,
    preview: chatMessages.find((m) => m.user)?.user?.slice(0, 80) ?? "Chat",
  });
}

function newChat() {
  currentChatId = crypto.randomUUID();
  chatMessages = [];
  webTouched = false;
  renderConversation();
  updateWebTouchedChip();
}

function initProgress(turn, modelIds, consensus) {
  const modelsMeta = modelIds.map((id) => ({
    label: modelLabel(id),
    modelId: id,
    state: "queued",
    text: "",
  }));
  turn.progress = {
    startedAt: Date.now(),
    phase: modelIds.length === 1 ? "single" : "minds",
    single: modelIds.length === 1 ? { ...modelsMeta[0], state: "queued" } : null,
    minds: modelIds.length > 1 ? modelsMeta : [],
    consensus: consensus ? { label: "Consensus", state: "queued", text: "" } : null,
  };
}

function handleStreamEvent(turn, event, data) {
  const p = turn.progress;
  if (!p) return;

  switch (event) {
    case "phase":
      p.phase = data.phase;
      if (data.phase === "minds" && data.models) {
        p.minds = data.models.map((m) => ({ label: m.label, modelId: m.id, state: "queued", text: "" }));
      }
      break;
    case "single_start":
      if (p.single) {
        p.single.label = data.label;
        p.single.state = "running";
      }
      break;
    case "mind_start":
      if (p.minds[data.index]) p.minds[data.index] = { ...p.minds[data.index], label: data.label, state: "running", text: "" };
      break;
    case "reasoning":
      if (data.role === "single" && p.single) p.single.state = "reasoning";
      if (data.role === "mind" && p.minds[data.index]) p.minds[data.index].state = "reasoning";
      if (data.role === "consensus" && p.consensus) p.consensus.state = "reasoning";
      break;
    case "first_token":
      if (data.role === "single" && p.single) p.single.state = "streaming";
      if (data.role === "mind" && p.minds[data.index]) p.minds[data.index].state = "streaming";
      if (data.role === "consensus" && p.consensus) p.consensus.state = "streaming";
      break;
    case "delta":
      if (data.role === "single" && p.single) {
        p.single.text = data.text;
        p.single.state = "streaming";
      } else if (data.role === "mind" && p.minds[data.index]) {
        p.minds[data.index].text = data.text;
        p.minds[data.index].state = "streaming";
      } else if (data.role === "consensus" && p.consensus) {
        p.consensus.text = data.text;
        p.consensus.state = "streaming";
      }
      renderConversation();
      break;
    case "single_done":
      if (p.single) p.single.state = data.result?.failed ? "failed" : "done";
      break;
    case "mind_done":
      if (p.minds[data.index]) {
        p.minds[data.index].state = data.result?.failed ? "failed" : "done";
        if (data.result?.text) p.minds[data.index].text = data.result.text;
      }
      break;
    case "consensus_start":
      p.phase = "consensus";
      if (p.consensus) p.consensus.state = "running";
      break;
    case "consensus_done":
      if (p.consensus) p.consensus.state = data.result?.failed ? "failed" : "done";
      break;
    case "done":
      if (data.reply?.proposedWebResearchQuery?.trim() && !turn.draftedSearchQuery) {
        turn.draftedSearchQuery = data.reply.proposedWebResearchQuery.trim();
      }
      const reformulationUsed = turn.search?.reformulationUsed;
      Object.assign(turn, {
        pending: false,
        ...data,
        reply: data.reply,
        results: data.results,
        consensus: data.consensus,
      });
      if (reformulationUsed && turn.search && typeof turn.search === "object") {
        turn.search.reformulationUsed = true;
      }
      if (!turn.draftedSearchQuery && data.reply?.proposedWebResearchQuery?.trim()) {
        turn.draftedSearchQuery = data.reply.proposedWebResearchQuery.trim();
      }
      const braveQ = confirmedBraveQueryForTurn(turn);
      if (braveQ) turn.draftedSearchQuery = braveQ;
      if (turn.search?.query || turn.search?.queries?.length) {
        webTouched = true;
        updateWebTouchedChip();
      }
      turn.progress = null;
      break;
    case "error":
      turn.pending = false;
      turn.progress = null;
      turn.error = data.error || "Stream error";
      if (data.search) turn.search = data.search;
      if (data.tier) turn.tier = data.tier;
      if (data.selectedTransport) turn.selectedTransport = data.selectedTransport;
      if (data.resolvedTransport) turn.resolvedTransport = data.resolvedTransport;
      if (typeof data.transportChanged === "boolean") turn.transportChanged = data.transportChanged;
      if (data.transportChangeReason) turn.transportChangeReason = data.transportChangeReason;
      if (turn.search?.query || turn.search?.queries?.length) {
        webTouched = true;
        updateWebTouchedChip();
      }
      break;
  }
}

function historyForRequest() {
  return buildChatHistory();
}

function turnConsumesWebResearchOffer(turn) {
  if (!turn) return false;
  if (turn.error) return true;
  if (turn.reply?.failed || turn.reply?.transportFailed) return true;
  return false;
}

function consumePendingWebResearchOffer(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.role === "assistant" && (entry.webResearchOffer || entry.webResearchOfferConsumed)) {
      delete entry.webResearchOffer;
      entry.webResearchOfferConsumed = true;
      return;
    }
  }
}

function appendCompletedTurnToHistory(history, turn) {
  if (turnConsumesWebResearchOffer(turn)) {
    consumePendingWebResearchOffer(history);
    return;
  }
  if (typeof turn.user === "string" && turn.user.trim()) history.push({ role: "user", content: turn.user });
  let assistantText = "";
  if (turn.reply && !turn.reply.failed && typeof turn.reply.text === "string") {
    assistantText = turn.reply.text;
  } else if (turn.consensus && !turn.consensus.failed && typeof turn.consensus.text === "string") {
    assistantText = turn.consensus.text;
  } else if (Array.isArray(turn.results)) {
    assistantText = turn.results
      .filter((r) => r && !r.failed && typeof r.text === "string" && r.text.trim())
      .map((r) => `${modelLabel(r.modelId)}: ${r.text}`)
      .join("\n\n");
  }
  const source = turn.search?.webSynthesisSucceeded ? "webResearch" : "chat";
  if (source === "webResearch" && assistantText.length > MAX_HISTORY_WEB_ANSWER_APPROX_CHARS) {
    assistantText = assistantText.slice(0, MAX_HISTORY_WEB_ANSWER_APPROX_CHARS).trimEnd();
  }
  if (assistantText.trim()) {
    const assistantTurn = { role: "assistant", content: assistantText, source };
    attachWebResearchOffer(assistantTurn, turn);
    history.push(assistantTurn);
  }
}

function buildChatHistory(upToIndex = chatMessages.length) {
  const history = [];
  for (let i = 0; i < upToIndex; i++) {
    const turn = chatMessages[i];
    if (!turn || turn.pending) continue;
    appendCompletedTurnToHistory(history, turn);
  }
  return history;
}

function attachWebResearchOffer(assistantTurn, turn) {
  const confirmedBrave = confirmedBraveQueryForTurn(turn);
  const resolution = resolveWebResearchOfferQuery({
    modelDraft: turn.draftedSearchQuery || turn.reply?.proposedWebResearchQuery,
    confirmedBraveQuery: confirmedBrave,
    routerProposedQuery: turn.search?.router?.proposedQuery,
    searchProposedQuery: turn.search?.proposedQuery,
    webBoundaryCrossed: turn.search?.webBoundaryCrossed,
    needsWebResearch: turn.reply?.needsWebResearch,
    userMessage: turn.user,
  });
  if (
    !shouldAttachWebResearchOffer(resolution, {
      needsWebResearch: turn.reply?.needsWebResearch,
      searchDeclined: turn.search?.searchDeclined,
      routerSearchAction: turn.search?.router?.action,
      webBoundaryCrossed: turn.search?.webBoundaryCrossed,
      confirmedBraveQuery: confirmedBrave,
    })
  ) {
    return;
  }
  if (resolution?.outcome !== "query") return;
  assistantTurn.webResearchOffer = {
    proposedQuery: resolution.query,
    reason: turn.reply?.needsWebResearchReason || "current_data_required",
  };
  if (confirmedBrave) assistantTurn.webResearchConfirmedQuery = confirmedBrave;
}

async function chatStream(body, onEvent) {
  const res = await fetch("/api/chat/stream", {
    method: "POST",
    headers: pilotHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(body),
    credentials: "same-origin",
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let event = "message";
      let dataLine = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7).trim();
        if (line.startsWith("data: ")) dataLine = line.slice(6);
      }
      if (dataLine) onEvent(event, JSON.parse(dataLine));
    }
  }
}

async function sendMessage() {
  const text = $("#messageInput").value.trim();
  if (!text) return;

  const models = selectedModelIds.slice(0, 1);
  if (!models.length) {
    setStatus("error", "No eligible model is available for the selected mode.");
    return;
  }
  const minds = 1;
  const consensus = false;
  const transport = selectedTransport === "e2ee" ? "e2ee" : "tee";
  let effectiveSearch = false;
  let confirmedQueryString = text;
  let proposedQueryForTelemetry = undefined;
  let reformulationUsedForTelemetry = false;
  let userConfirmedConstructedQuery = false;
  let searchDeclinedMeta = null;
  const history = historyForRequest();
  let preflight = null;
  const shouldPreflight = transport !== "e2ee" && !!config.search?.enabled && !neverSuggestSearch();
  if (shouldPreflight) {
    try {
      preflight = await api("/api/search/preflight", { message: text, history });
    } catch {
      preflight = null;
    }
  }
  if (shouldPreflight && !preflight) {
    setStatus("error", "Could not prepare web search. Nothing was sent to the web.");
    return;
  }
  if (preflight?.router?.action === "clarify") {
    const modelId = models[0];
    const turn = {
      user: text,
      pending: false,
      minds: 1,
      models,
      consensus: false,
      selectedTransport: transport,
      resolvedTransport: transport,
      transport,
      search: {
        requested: false,
        performed: false,
        braveQuerySent: false,
        webBoundaryCrossed: false,
        webSourcesRetrieved: false,
        webSynthesisSucceeded: false,
        router: preflight.router,
        provider: "Brave",
        results: [],
        queries: [],
      },
      reply: {
        modelId,
        modelLabel: modelLabel(modelId),
        text: preflight.message || "I need one clarification before searching the web. What exactly should I search for?",
        failed: false,
        transportFailed: false,
        latencyMs: 0,
        retryCount: 0,
        transport,
        tier: "Confidential TEE",
        attestationVerified: false,
        serverStorage: "none",
      },
      elapsedMs: 0,
    };
    chatMessages.push(turn);
    $("#messageInput").value = "";
    renderConversation();
    setStatus("idle", "Clarification needed. Nothing was sent to the web.");
    $("#messageInput")?.focus();
    await saveCurrentChat();
    return;
  }
  if (preflight?.quotaExceeded && preflight.searchWorthy) {
    const modelId = models[0];
    const turn = {
      user: text,
      pending: false,
      minds: 1,
      models,
      consensus: false,
      selectedTransport: transport,
      resolvedTransport: transport,
      transport,
      search: {
        requested: true,
        performed: false,
        braveQuerySent: false,
        webBoundaryCrossed: false,
        webSourcesRetrieved: false,
        webSynthesisSucceeded: false,
        blocked: false,
        quotaExceeded: true,
        quota: preflight.quota,
        provider: "Brave",
        results: [],
        queries: [],
      },
      reply: {
        modelId,
        modelLabel: modelLabel(modelId),
        text: preflight.message || "You've used your free web searches for today.\n\nPrivate chat is still open.",
        failed: false,
        transportFailed: false,
        latencyMs: 0,
        retryCount: 0,
        transport,
        tier: "Confidential TEE",
        attestationVerified: false,
        serverStorage: "none",
      },
      elapsedMs: 0,
    };
    chatMessages.push(turn);
    $("#messageInput").value = "";
    renderConversation();
    setStatus("idle", "Web search resets tomorrow. Private chat is still open.");
    $("#messageInput")?.focus();
    await saveCurrentChat();
    return;
  }
  if (preflight?.router?.action === "search" && !preflight.identityQuestion && !preflight.rawUserTextWasUsedAsQuery) {
    const proposedQuery = preflight.proposedQuery || text;
    proposedQueryForTelemetry = preflight.proposedQuery || undefined;
    const editedQuery = await confirmWebSearch(proposedQuery, {
      confirmationRequired: preflight.confirmationRequired,
      queryUsesContext: preflight.queryUsesContext,
      queryDiffersFromRawUserText: preflight.queryDiffersFromRawUserText,
    });
    if (editedQuery) {
      effectiveSearch = true;
      confirmedQueryString = editedQuery;
      userConfirmedConstructedQuery = true;
    } else {
      searchDeclinedMeta = {
        requested: false,
        searchDeclined: true,
        performed: false,
        braveQuerySent: false,
        webBoundaryCrossed: false,
        webSourcesRetrieved: false,
        webSynthesisSucceeded: false,
        router: preflight.router,
        proposedQuery: preflight.proposedQuery,
        provider: "Brave",
        results: [],
        queries: [],
      };
    }
  }
  if (transport === "e2ee" && !effectiveSearch) {
    await executeBrowserE2eeTurn({
      text,
      models,
      history,
      clearInput: true,
    });
    return;
  }
  await executeChatTurn({
    text,
    models,
    minds,
    consensus,
    transport,
    history,
    effectiveSearch,
    confirmedQueryString,
    proposedQuery: proposedQueryForTelemetry,
    reformulationUsed: reformulationUsedForTelemetry,
    userConfirmedConstructedQuery,
    searchDeclinedMeta,
    clearInput: true,
  });
}

function historyBeforeIndex(turnIndex) {
  return buildChatHistory(turnIndex);
}

async function retryReformulationSearchForTurn(turnIndex) {
  const turn = chatMessages[turnIndex];
  if (!turn || turn.pending) return;
  const offer = turn.search?.reformulationOffer;
  if (!offer?.proposedQuery || turn.search?.reformulationUsed) {
    setStatus("error", "A refined search is not available for this turn.");
    return;
  }
  const editedQuery = await confirmWebSearch(offer.proposedQuery, {
    confirmationRequired: true,
    queryUsesContext: true,
    queryDiffersFromRawUserText: offer.proposedQuery !== String(turn.user ?? "").trim(),
  });
  if (!editedQuery) return;
  turn.draftedSearchQuery = editedQuery;
  turn.pending = true;
  turn.error = null;
  turn.reply = null;
  turn.search = { ...turn.search, reformulationUsed: true };
  initProgress(turn, turn.models || selectedModelIds.slice(0, 1), false);
  renderConversation();
  $("#sendBtn").disabled = true;
  setStatus("busy", "Searching the web…");
  try {
    await chatStream(
      {
        message: turn.user,
        confirmedQueryString: editedQuery,
        proposedQuery: offer.proposedQuery,
        reformulationUsed: true,
        userConfirmedConstructedQuery: true,
        history: historyBeforeIndex(turnIndex),
        models: turn.models || selectedModelIds.slice(0, 1),
        consensus: false,
        transport: turn.transport || "tee",
        search: true,
      },
      (event, data) => {
        handleStreamEvent(turn, event, data);
        if (event === "delta") return;
        if (event === "done" || event === "error") {
          stopProgressTimer();
          renderConversation();
        } else if (["phase", "single_start", "single_done"].includes(event)) {
          renderConversation();
        }
      },
    );
    if (turn.pending) {
      turn.pending = false;
      turn.error = turn.error || "Connection closed before completion";
    }
  } catch (e) {
    turn.pending = false;
    turn.progress = null;
    turn.error = e.message;
    setStatus("error", e.message);
  }
  stopProgressTimer();
  renderConversation();
  $("#sendBtn").disabled = false;
  if (!turn.error) setStatus("idle", PRIVACY_STATUS);
  await saveCurrentChat();
}

async function retryWebSearchForTurn(turnIndex) {
  const turn = chatMessages[turnIndex];
  if (!turn || turn.pending) return;
  if (!turnSearchOfferActive(turn)) {
    setStatus("error", "Web search is not available for this turn.");
    return;
  }
  const router = turn.search?.router;
  const proposedQuery = proposedQueryForTurn(turn);
  const editedQuery = await confirmWebSearch(proposedQuery, {
    confirmationRequired: router?.confirmationRequired !== false,
    queryUsesContext: router?.queryUsesContext ?? false,
    queryDiffersFromRawUserText:
      router?.queryDiffersFromRawUserText ?? proposedQuery !== String(turn.user ?? "").trim(),
  });
  if (!editedQuery) return;
  turn.draftedSearchQuery = editedQuery;
  turn.pending = true;
  turn.error = null;
  turn.reply = null;
  turn.search = true;
  initProgress(turn, turn.models || selectedModelIds.slice(0, 1), false);
  renderConversation();
  $("#sendBtn").disabled = true;
  setStatus("busy", "Searching the web…");
  try {
    await chatStream(
      {
        message: turn.user,
        confirmedQueryString: editedQuery,
        proposedQuery,
        userConfirmedConstructedQuery: true,
        history: historyBeforeIndex(turnIndex),
        models: turn.models || selectedModelIds.slice(0, 1),
        consensus: false,
        transport: turn.transport || "tee",
        search: true,
      },
      (event, data) => {
        handleStreamEvent(turn, event, data);
        if (event === "delta") return;
        if (event === "done" || event === "error") {
          stopProgressTimer();
          renderConversation();
        } else if (["phase", "single_start", "single_done"].includes(event)) {
          renderConversation();
        }
      },
    );
    if (turn.pending) {
      turn.pending = false;
      turn.error = turn.error || "Connection closed before completion";
    }
  } catch (e) {
    turn.pending = false;
    turn.progress = null;
    turn.error = e.message;
    setStatus("error", e.message);
  }
  stopProgressTimer();
  renderConversation();
  $("#sendBtn").disabled = false;
  if (!turn.error) setStatus("idle", PRIVACY_STATUS);
  await saveCurrentChat();
}

async function executeChatTurn(opts) {
  const {
    text,
    models,
    minds,
    consensus,
    transport,
    history,
    effectiveSearch,
    confirmedQueryString,
    proposedQuery,
    reformulationUsed,
    userConfirmedConstructedQuery,
    searchDeclinedMeta,
    clearInput,
  } = opts;
  const turn = {
    user: text,
    pending: true,
    minds,
    models,
    consensus,
    selectedTransport: transport,
    transport,
    search: effectiveSearch ? true : searchDeclinedMeta,
    draftedSearchQuery: effectiveSearch ? confirmedQueryString : undefined,
  };
  initProgress(turn, models, consensus);
  chatMessages.push(turn);
  renderConversation();
  if (clearInput) $("#messageInput").value = "";
  $("#sendBtn").disabled = true;
  startProgressTimer(turn);
  setStatus("busy", effectiveSearch ? "Searching the web…" : `${selectedTransportLabel()} · inference in progress…`);
  try {
    await chatStream(
      {
        message: text,
        confirmedQueryString: effectiveSearch ? confirmedQueryString : undefined,
        proposedQuery: effectiveSearch ? proposedQuery : undefined,
        reformulationUsed: effectiveSearch && reformulationUsed ? true : undefined,
        userConfirmedConstructedQuery,
        history,
        models,
        consensus,
        transport,
        search: effectiveSearch,
      },
      (event, data) => {
        handleStreamEvent(turn, event, data);
        if (event === "delta") return;
        if (event === "done" || event === "error") {
          stopProgressTimer();
          if (searchDeclinedMeta && data?.search?.router && !data.search.webBoundaryCrossed) {
            turn.search = { ...searchDeclinedMeta, ...data.search, searchDeclined: true, requested: false };
          }
          renderConversation();
        } else if (
          ["phase", "mind_start", "single_start", "consensus_start", "mind_done", "single_done"].includes(event)
        ) {
          renderConversation();
        }
      },
    );
    if (turn.pending) {
      turn.pending = false;
      turn.error = turn.error || "Connection closed before completion";
    }
  } catch (e) {
    turn.pending = false;
    turn.progress = null;
    turn.error = e.message;
    setStatus("error", e.message);
  }
  stopProgressTimer();
  renderConversation();
  $("#sendBtn").disabled = false;
  if (!turn.error) setStatus("idle", PRIVACY_STATUS);
  if (clearInput) $("#messageInput")?.focus();
  await saveCurrentChat();
}

async function executeBrowserE2eeTurn({ text, models, history, clearInput }) {
  const modelId = models[0];
  const meta = modelMeta(modelId);
  if (!window.ConclaveE2eeChat?.runBrowserVerifiedE2eeChat) {
    setStatus("error", "Browser E2EE bundle did not load.");
    return;
  }
  if (!meta?.chuteId) {
    setStatus("error", "Selected model is not available for browser E2EE.");
    return;
  }
  const started = performance.now();
  const turn = {
    user: text,
    pending: true,
    minds: 1,
    models,
    consensus: false,
    selectedTransport: "e2ee",
    resolvedTransport: "e2ee",
    transport: "e2ee",
    search: false,
  };
  initProgress(turn, models, false);
  if (turn.progress?.single) {
    turn.progress.phase = "browser_e2ee";
    turn.progress.single.state = "verifying";
    turn.progress.steps = [
      { key: "instance", label: "Finding enclave", state: "queued" },
      { key: "evidence", label: "Fetching attestation evidence", state: "queued" },
      { key: "verify", label: "Verifying Intel TDX + NVIDIA GPUs", state: "queued" },
      { key: "binding", label: "Checking key binding", state: "queued" },
      { key: "encrypt", label: "Encrypting in your browser", state: "queued" },
      { key: "model", label: "Waiting for encrypted model response", state: "queued" },
      { key: "decrypt", label: "Decrypting locally", state: "queued" },
    ];
  }
  chatMessages.push(turn);
  renderConversation();
  if (clearInput) $("#messageInput").value = "";
  $("#sendBtn").disabled = true;
  startProgressTimer(turn);
  setStatus("busy", "Browser verifying enclave, then encrypting locally…");
  try {
    const result = await window.ConclaveE2eeChat.runBrowserVerifiedE2eeChat({
      model: { id: modelId, label: modelLabel(modelId), chuteId: meta.chuteId },
      messages: [...history, { role: "user", content: text }],
      maxTokens: 4096,
      temperature: 0.3,
      onStep: (step, state) => setE2eeProgress(turn, step, state),
    });
    const latencyMs = Math.round(performance.now() - started);
    turn.pending = false;
    turn.progress = null;
    turn.elapsedMs = latencyMs;
    turn.browserVerification = result.browserVerification;
    turn.verificationExport = result.verificationExport;
    turn.reply = {
      modelId,
      modelLabel: modelLabel(modelId),
      text: result.text || "",
      failed: !result.text,
      transportFailed: false,
      failureReason: result.text
        ? undefined
        : `Decrypted response had no displayable assistant text. Shape: ${JSON.stringify(result.emptyTextDebug || {})}`,
      latencyMs,
      retryCount: 0,
      transport: "e2ee",
      tier: "Browser-verified E2EE",
      attestationVerified: true,
      serverStorage: "none",
    };
    turn.tier = {
      id: "browser-e2ee",
      label: "Browser-verified E2EE",
      detail:
        "Your browser verified TDX + NVIDIA hardware bound to the key, encrypted the prompt locally, and decrypted the response locally. Measurement provenance is not yet verified.",
      private: true,
    };
    setStatus("idle", "Browser-verified E2EE complete.");
  } catch (e) {
    const latencyMs = Math.round(performance.now() - started);
    turn.pending = false;
    turn.progress = null;
    turn.elapsedMs = latencyMs;
    turn.error = e.message || String(e);
    if (e.browserVerification) turn.browserVerification = e.browserVerification;
    turn.reply = {
      modelId,
      modelLabel: modelLabel(modelId),
      text: "",
      failed: true,
      transportFailed: true,
      failureReason: turn.error,
      latencyMs,
      retryCount: 0,
      transport: "e2ee",
      tier: "Browser-verified E2EE",
      attestationVerified: !!e.browserVerification,
      serverStorage: "none",
    };
    setStatus("error", turn.error);
  }
  stopProgressTimer();
  renderConversation();
  $("#sendBtn").disabled = false;
  if (clearInput) $("#messageInput")?.focus();
  await saveCurrentChat();
}

function showApp() {
  $("#gate").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#menuBtn")?.removeAttribute("hidden");
}

function showGate() {
  $("#gate").classList.remove("hidden");
  $("#app").classList.add("hidden");
  $("#menuBtn")?.setAttribute("hidden", "");
  closeMenu();
}

function openMenu() {
  const menu = $("#appMenu");
  menu.classList.remove("hidden");
  menu.setAttribute("aria-hidden", "false");
}

function closeMenu() {
  const menu = $("#appMenu");
  menu.classList.add("hidden");
  menu.setAttribute("aria-hidden", "true");
}

function openModelSheet() {
  buildModelPicker();
  $("#modelSheet").showModal();
  $("#modelSearch")?.focus();
}

function closeModelSheet() {
  $("#modelSheet").close();
}

async function initGate() {
  const status = await api("/api/auth/status");
  if (!status.gateRequired || status.authed) {
    showApp();
    return;
  }
  const saved = localStorage.getItem(PASSPHRASE_KEY);
  if (saved) {
    $("#gatePass").value = saved;
    try {
      await api("/api/auth/login", { passphrase: saved });
      showApp();
      return;
    } catch {
      localStorage.removeItem(PASSPHRASE_KEY);
    }
  }
  showGate();
}

async function tryLogin() {
  const passphrase = $("#gatePass").value;
  try {
    await api("/api/auth/login", { passphrase });
    localStorage.setItem(PASSPHRASE_KEY, passphrase);
    $("#gateError").classList.add("hidden");
    showApp();
  } catch (e) {
    $("#gateError").textContent = e.message;
    $("#gateError").classList.remove("hidden");
  }
}

async function loadHistoryList() {
  const chats = await dbGetAll("chats");
  chats.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  const ul = $("#historyList");
  ul.innerHTML = chats.length
    ? chats
        .map(
          (c) =>
            `<li data-id="${c.id}">${escapeHtml(c.preview || "Chat")} <span class="muted">${new Date(c.updatedAt).toLocaleString()}</span></li>`,
        )
        .join("")
    : "<li class='muted'>No saved conversations</li>";
  ul.querySelectorAll("li[data-id]").forEach((li) => {
    li.addEventListener("click", async () => {
      const all = await dbGetAll("chats");
      const c = all.find((x) => x.id === li.dataset.id);
      if (c) {
        currentChatId = c.id;
        chatMessages = c.messages || [];
        webTouched = chatMessages.some(
          (turn) => typeof turn.search === "object" && (turn.search.query || turn.search.queries?.length),
        );
        renderConversation();
        updateWebTouchedChip();
        $("#historyDialog").close();
      }
    });
  });
}

function openInvitationDialog() {
  $("#invitationCode").value = "";
  $("#invitationStatus").textContent = invitationStatusText();
  $("#invitationDialog").showModal();
}

async function saveInvitationCode() {
  const code = $("#invitationCode").value.trim();
  if (!code) {
    $("#invitationStatus").textContent = "Paste an invitation code first.";
    return;
  }
  $("#saveInvitation").disabled = true;
  $("#invitationStatus").textContent = "Checking invitation…";
  try {
    const result = await api("/api/invitation/verify", { code });
    if (!result.valid) {
      $("#invitationStatus").textContent = result.message || "Invitation code is invalid or expired.";
      return;
    }
    localStorage.setItem(PILOT_TOKEN_KEY, code);
    const expiry = result.expiresAt ? ` Expires ${new Date(result.expiresAt).toLocaleDateString()}.` : "";
    $("#invitationStatus").textContent = `Invitation saved.${expiry}`;
  } catch (e) {
    $("#invitationStatus").textContent = e.message || "Could not verify invitation.";
  } finally {
    $("#saveInvitation").disabled = false;
  }
}

async function openDashboardWithInvitation(e) {
  e.preventDefault();
  const code = localStorage.getItem(PILOT_TOKEN_KEY)?.trim();
  if (!code) {
    closeMenu();
    openInvitationDialog();
    $("#invitationStatus").textContent = "Enter an invitation code to open Dashboard-dev.";
    return;
  }
  try {
    const result = await api("/api/invitation/verify", { code });
    if (!result.valid) throw new Error(result.message || "Invitation code is invalid or expired.");
    window.location.href = "/dashboard";
  } catch {
    closeMenu();
    openInvitationDialog();
    $("#invitationStatus").textContent = "Saved invitation could not be verified. Paste a current code to open Dashboard-dev.";
  }
}

$("#gateBtn")?.addEventListener("click", tryLogin);
$("#gatePass")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") tryLogin();
});
$("#sendBtn").addEventListener("click", sendMessage);
$("#messageInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});
$("#menuBtn").addEventListener("click", openMenu);
$("#closeMenuBtn").addEventListener("click", closeMenu);
$("#appMenu").addEventListener("click", (e) => {
  if (e.target.id === "appMenu") closeMenu();
});
$("#modelPickerBtn").addEventListener("click", openModelSheet);
$("#closeModelSheet").addEventListener("click", closeModelSheet);
$("#modelSearch").addEventListener("input", (e) => {
  modelSearch = e.target.value;
  buildModelPicker();
});
$("#transportTee")?.addEventListener("click", () => setTransport("tee"));
$("#transportE2ee")?.addEventListener("click", () => setTransport("e2ee"));
document.querySelectorAll(".prompt-chips button").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = $("#messageInput");
    input.value = btn.dataset.prompt || "";
    input.focus();
  });
});
$("#confirmSearchSend")?.addEventListener("click", () => closeSearchConfirm(true));
$("#cancelSearchSend")?.addEventListener("click", () => closeSearchConfirm(false));
$("#searchConfirmDialog")?.addEventListener("cancel", (e) => {
  e.preventDefault();
  closeSearchConfirm(false);
});
$("#newChatBtn").addEventListener("click", () => {
  newChat();
  closeMenu();
});
$("#historyBtn").addEventListener("click", async () => {
  await loadHistoryList();
  closeMenu();
  $("#historyDialog").showModal();
});
$("#closeHistory").addEventListener("click", () => $("#historyDialog").close());
$("#invitationBtn").addEventListener("click", () => {
  closeMenu();
  openInvitationDialog();
});
$("#dashboardLink").addEventListener("click", openDashboardWithInvitation);
$("#saveInvitation").addEventListener("click", saveInvitationCode);
$("#removeInvitation").addEventListener("click", async () => {
  localStorage.removeItem(PILOT_TOKEN_KEY);
  try {
    await api("/api/invitation/clear", {});
  } catch {
    // Local removal is still the important client-side state reset.
  }
  $("#invitationCode").value = "";
  $("#invitationStatus").textContent = "Invitation removed from this browser.";
});
$("#closeInvitation").addEventListener("click", () => $("#invitationDialog").close());
$("#saveHistory").addEventListener("change", (e) => {
  localStorage.setItem(SAVE_KEY, e.target.checked ? "true" : "false");
});
$("#neverSuggestSearch")?.addEventListener("change", (e) => {
  setNeverSuggestSearch(e.target.checked);
});
$("#clearHistory").addEventListener("click", async () => {
  if (!confirm("Clear all saved conversations on this device?")) return;
  await dbClear("chats");
  await dbClear("feedback");
  newChat();
});
(async () => {
  config = await api("/api/config");
  if (config.siteName) document.title = config.siteName;
  const defaultId = resolveDefaultModelId();
  selectedModelIds = defaultId ? [defaultId] : [];
  updateTransportUI();
  setStatus("idle", PRIVACY_STATUS);
  if (localStorage.getItem(SAVE_KEY) === null) localStorage.setItem(SAVE_KEY, "false");
  $("#saveHistory").checked = saveHistoryEnabled();
  const neverSuggest = $("#neverSuggestSearch");
  if (neverSuggest) {
    neverSuggest.checked = neverSuggestSearch();
    updatePrivacyNote();
  }
  updateTransportUI();
  await initGate();
  newChat();
})();
