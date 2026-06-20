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
  /** Brave-ready query drafted in the structured marker — not user prose. */
  proposedWebResearchQuery?: string;
  /** Reformulated Brave query after insufficient web synthesis — new confirmed crossing. */
  proposedFollowupWebResearchQuery?: string;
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

const THINKING_RE = /<\/?(?:think|redacted_thinking)[^>]*>/gi;
const PSEUDO_TOOL_CALL_RE = /^\s*[\w./-]+:tool_call\b/i;
const NEEDS_WEB_RESEARCH_RE = /^\s*\[needs_web_research:current_data_required\]\s*(?:\r?\n)?/i;
const PROPOSED_QUERY_RE = /^\s*\[proposed_query:([^\]\n]+)\]\s*(?:\r?\n)?/i;
const PROPOSED_FOLLOWUP_QUERY_RE = /^\s*\[proposed_followup_query:([^\]\n]+)\]\s*(?:\r?\n)?/i;
// Inline variants (unanchored): some models emit the marker mid/end body instead of as a
// leading line. These control tokens must never survive into the user-visible answer, so we
// sweep them from anywhere after the leading-position routing parse.
const ANY_NEEDS_WEB_RESEARCH_RE = /\[needs_web_research:current_data_required\]/gi;
const ANY_PROPOSED_QUERY_RE = /\[proposed_query:[^\]\n]+\]/gi;
const ANY_PROPOSED_FOLLOWUP_QUERY_RE = /\[proposed_followup_query:[^\]\n]+\]/gi;
const ANY_PROPOSED_QUERY_CAPTURE = /\[proposed_query:([^\]\n]+)\]/i;
const ANY_PROPOSED_FOLLOWUP_QUERY_CAPTURE = /\[proposed_followup_query:([^\]\n]+)\]/i;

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
  proposedWebResearchQuery?: string;
  proposedFollowupWebResearchQuery?: string;
  body: string;
} {
  let rest = content;
  const needsWebResearch = NEEDS_WEB_RESEARCH_RE.test(rest);
  if (needsWebResearch) rest = rest.replace(NEEDS_WEB_RESEARCH_RE, "");
  let proposedWebResearchQuery: string | undefined;
  const proposedMatch = rest.match(PROPOSED_QUERY_RE);
  if (proposedMatch) {
    proposedWebResearchQuery = proposedMatch[1].trim();
    rest = rest.slice(proposedMatch[0].length);
  }
  let proposedFollowupWebResearchQuery: string | undefined;
  const followupMatch = rest.match(PROPOSED_FOLLOWUP_QUERY_RE);
  if (followupMatch) {
    proposedFollowupWebResearchQuery = followupMatch[1].trim();
    rest = rest.slice(followupMatch[0].length);
  }
  // Defensive sweep: capture any marker the model placed inline (not as a leading line) so
  // its query is still usable for the reformulation offer, then strip every marker token
  // from the body. A leaked control token in user-visible prose is a North Star violation.
  if (!proposedFollowupWebResearchQuery) {
    const inlineFollowup = rest.match(ANY_PROPOSED_FOLLOWUP_QUERY_CAPTURE);
    if (inlineFollowup) proposedFollowupWebResearchQuery = inlineFollowup[1].trim();
  }
  if (!proposedWebResearchQuery) {
    const inlineProposed = rest.match(ANY_PROPOSED_QUERY_CAPTURE);
    if (inlineProposed) proposedWebResearchQuery = inlineProposed[1].trim();
  }
  rest = rest
    .replace(ANY_NEEDS_WEB_RESEARCH_RE, "")
    .replace(ANY_PROPOSED_FOLLOWUP_QUERY_RE, "")
    .replace(ANY_PROPOSED_QUERY_RE, "")
    .replace(/\n{3,}/g, "\n\n");
  return {
    needsWebResearch,
    proposedWebResearchQuery: proposedWebResearchQuery || undefined,
    proposedFollowupWebResearchQuery: proposedFollowupWebResearchQuery || undefined,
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
  const proposedWebResearchQuery = marker.proposedWebResearchQuery;
  const proposedFollowupWebResearchQuery = marker.proposedFollowupWebResearchQuery;
  const finalText = marker.body;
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
    proposedWebResearchQuery,
    proposedFollowupWebResearchQuery,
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
