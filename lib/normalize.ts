/** Normalize OpenAI-shaped completion responses across Chutes model quirks. */

export type FailureType =
  | "none"
  | "blank"
  | "reasoning_budget_exhausted"
  | "thinking_leak"
  | "tool_call_leak"
  | "http_error";

export interface NormalizedResponse {
  /** User-visible answer — content field only; never promoted from reasoning. */
  finalText: string;
  reasoningText?: string;
  finishReason?: string;
  needsWebResearch?: boolean;
  needsWebResearchReason?: "current_data_required";
  /** Confirmable Web Research plan drafted by the private model. */
  webResearchPlan?: WebResearchPlan;
  inputTokens?: number;
  outputTokens?: number;
  /** True when finalText is suitable for scoring and display. */
  usable: boolean;
  isBlank: boolean;
  hadThinkingLeak: boolean;
  failureType: FailureType;
  contentField: string;
  reasoningField: string;
  raw: unknown;
}

export type WebResearchAction =
  | { kind: "search"; query: string }
  | { kind: "fetch_url"; url: string };

export interface WebResearchPlan {
  question: string;
  actions: WebResearchAction[];
}

const THINKING_RE = /<\/?(?:think|redacted_thinking)[^>]*>/gi;
const PSEUDO_TOOL_CALL_RE = /^\s*[\w./-]+:tool_call\b/i;
// Some models occasionally typo the tag as web_research_research. Treat that as
// the same plan shape so control text never leaks into the visible answer.
const WEB_RESEARCH_PLAN_BLOCK_RE = /\[(web_research_(?:plan|research))\]([\s\S]*?)\[\/\1\]/i;
const ANY_WEB_RESEARCH_PLAN_BLOCK_RE = /\[web_research_(?:plan|research)\][\s\S]*?\[\/web_research_(?:plan|research)\]/gi;

const compact = (text: string) => String(text ?? "").replace(/\s+/g, " ").trim();

function parseWebResearchPlanBlock(block: string): WebResearchPlan | undefined {
  let question = "";
  const actions: WebResearchAction[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(question|search|fetch_url)\s*:\s*(.+)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = compact(match[2]);
    if (!value) continue;
    if (key === "question" && !question) question = value;
    if (key === "search") actions.push({ kind: "search", query: value });
    if (key === "fetch_url") actions.push({ kind: "fetch_url", url: value });
  }
  if (!question || actions.length === 0) return undefined;
  return { question, actions };
}

/**
 * Privacy-mode hinge parser — transport-agnostic, zero server deps.
 *
 * Reads structured marker lines from raw model content (string in → structured out).
 * Used server-side today via normalizeCompletion; post browser→enclave E2EE the browser
 * decrypts first and calls this same function — relocation is "call elsewhere," not rewrite.
 *
 * The marker is the mode-switch boundary:
 * - Today: private answer → search offer (user confirms before Brave).
 * - Post-WASM opt-in private chat: browser-private turn → explicitly crossing search turn.
 *
 * Search execution after user confirmation stays boundary-explicit and server-mediated
 * (Brave + synthesis); that leg is invariant regardless of where the marker is first read.
 *
 * WASM default path: (c) opt-in max-privacy private chat; full client-side marker read (a)
 * is a future cutover, not a prerequisite for item 1.
 */
export function parseWebResearchMarkerContent(content: string): {
  needsWebResearch: boolean;
  webResearchPlan?: WebResearchPlan;
  body: string;
} {
  const match = content.match(WEB_RESEARCH_PLAN_BLOCK_RE);
  const webResearchPlan = match ? parseWebResearchPlanBlock(match[2]) : undefined;
  const needsWebResearch = !!webResearchPlan;
  let rest = content
    .replace(ANY_WEB_RESEARCH_PLAN_BLOCK_RE, "")
    .replace(/\n{3,}/g, "\n\n");
  rest = rest
    .replace(/\n{3,}/g, "\n\n");
  return {
    needsWebResearch,
    webResearchPlan,
    body: rest.trim(),
  };
}

export function stripThinkingBlocks(text: string): string {
  return text.replace(THINKING_RE, "").trim();
}

function extractMessageFields(msg: Record<string, unknown>): { content: string; reasoning: string } {
  const rawContent = msg.content;
  const content = rawContent == null ? "" : String(rawContent);
  const reasoning = String(
    msg.reasoning_content ?? msg.reasoning ?? (msg as any).reasoning_text ?? "",
  );
  return { content, reasoning };
}

export function normalizeCompletion(raw: unknown): NormalizedResponse {
  const r = raw as any;
  const choice = r?.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const { content, reasoning } = extractMessageFields(msg);
  const cleanContent = stripThinkingBlocks(content);
  const cleanReasoning = stripThinkingBlocks(reasoning);
  const hadThinkingLeak = THINKING_RE.test(content) || /redacted_thinking/i.test(content);
  const hadToolCallLeak = PSEUDO_TOOL_CALL_RE.test(cleanContent) || /\btool_call\b/i.test(cleanContent);
  const marker = parseWebResearchMarkerContent(cleanContent);
  const needsWebResearch = marker.needsWebResearch;
  const webResearchPlan = marker.webResearchPlan;
  const finalText = marker.body || (webResearchPlan ? "This needs Web Research to answer with current sources." : "");
  const finishReason = choice.finish_reason as string | undefined;

  let failureType: FailureType = "none";
  let usable = finalText.length > 0 && !hadThinkingLeak && !hadToolCallLeak;

  if (hadToolCallLeak && finalText.length > 0) {
    failureType = "tool_call_leak";
    usable = false;
  } else if (hadThinkingLeak && finalText.length > 0) {
    failureType = "thinking_leak";
    usable = false;
  } else if (finalText.length === 0 && cleanReasoning.length > 0) {
    // Reasoning consumed budget or model never wrote final content — do not promote.
    failureType =
      finishReason === "length" ? "reasoning_budget_exhausted" : "blank";
    usable = false;
  } else if (finalText.length === 0) {
    failureType = "blank";
    usable = false;
  }

  return {
    finalText,
    reasoningText: cleanReasoning || undefined,
    finishReason,
    needsWebResearch,
    needsWebResearchReason: needsWebResearch ? "current_data_required" : undefined,
    webResearchPlan,
    inputTokens: r?.usage?.prompt_tokens,
    outputTokens: r?.usage?.completion_tokens,
    usable,
    isBlank: finalText.length === 0,
    hadThinkingLeak,
    failureType,
    contentField: content.slice(0, 500),
    reasoningField: reasoning.slice(0, 500),
    raw,
  };
}

export function slugModel(model: string): string {
  return model.replace(/[/\\:]/g, "_");
}
