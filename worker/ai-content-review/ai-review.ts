import z from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { SanityDocument } from "sanity";

import {
  isRefField,
  type InternetResourceType,
  type TaxonomyRefField,
} from "../../shared/internet-resource";

import { getClaudeClient } from "./llm-client";
import { type RefDoc } from "../sanity/utils";
import { logger } from "../utils/logger";
import { getSystemPrompt, getUserMessage } from "./prompt";
import type {
  Model,
  OutputConfig,
  ThinkingConfigParam,
} from "@anthropic-ai/sdk/resources";
import {
  getOutputSchemaForDocType,
  zDefaultReview,
  type AiReview,
  type TagEvidence,
} from "./schema";

export type ReviewInput = { doc: SanityDocument; content: string };

/**
 * Filters reference _ids returned by the AI against the known taxonomies,
 * dropping any hallucinated ids. Logs whatever it drops so we can spot patterns.
 *
 * @param aiReview
 * @param refDocs
 * @returns
 */
function getValidAiReview<T extends AiReview>(
  aiReview: T,
  refDocs: Record<TaxonomyRefField, RefDoc[]>,
): T {
  const result: Record<string, unknown> = { ...aiReview };

  for (const [key, value] of Object.entries(aiReview)) {
    if (!isRefField(key) || !Array.isArray(value)) {
      continue;
    }

    const validIds = new Set((refDocs[key] ?? []).map((d) => d._id));
    const filtered = (value as string[]).filter((id) => validIds.has(id));

    if (filtered.length !== value.length) {
      logger.warn("getValidAiReview:dropped_refs", {
        field: key,
        dropped: (value as string[]).filter((id) => !validIds.has(id)),
      });
    }

    result[key] = filtered;
  }

  return result as T;
}

// Short list entries ("Siblings", "Death of a Parent") are valid evidence for
// a dedicated group, so only reject quotes too short to locate reliably
const minQuoteChars = 6;

/**
 * Normalises text for quote matching: drops markdown link targets and
 * formatting characters, straightens quotes and dashes, and collapses
 * whitespace, so a quote copied from rendered text still matches the markdown.
 *
 * @param text
 * @returns
 */
export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/[*_`#>[\]|]/g, " ")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * True when the quote appears in the normalised content. A quote the model
 * shortened with an ellipsis ("…" or "...") matches when every part appears,
 * in order.
 *
 * @param quote
 * @param haystack content already passed through `normalizeForQuoteMatch`
 * @returns
 */
export function quoteAppearsIn(quote: string, haystack: string): boolean {
  const parts = quote
    .split(/\.{3}|…/)
    .map(normalizeForQuoteMatch)
    .filter((part) => part.length > 0);
  if (parts.length === 0 || parts.every((p) => p.length < minQuoteChars)) {
    return false;
  }

  let from = 0;
  for (const part of parts) {
    const at = haystack.indexOf(part, from);
    if (at === -1) {
      return false;
    }
    from = at + part.length;
  }
  return true;
}

export type DroppedTag = {
  field: string;
  id: string;
  reason: "no_evidence" | "quote_not_found" | "low_confidence";
  quote?: string;
};

export type EvidenceCheck = {
  /** Evidence for every tag that was kept. */
  kept: TagEvidence[];
  /** Tags removed by the check; low-confidence ones are for an editor to decide. */
  dropped: DroppedTag[];
};

/**
 * Keeps a reference tag only when the review gives evidence for it whose quote
 * really appears in the fetched content and whose confidence isn't low. This
 * is the code-side half of the quote gate: the model can't keep or add a tag
 * on the strength of the existing document or a paraphrase.
 *
 * @param aiReview
 * @param content
 * @returns
 */
export function applyEvidenceCheck<T extends AiReview>(
  aiReview: T,
  content: string,
): { review: T; evidence: EvidenceCheck } {
  const evidenceList: TagEvidence[] =
    "tagEvidence" in aiReview && Array.isArray(aiReview.tagEvidence)
      ? aiReview.tagEvidence
      : [];
  const haystack = normalizeForQuoteMatch(content);
  const result: Record<string, unknown> = { ...aiReview };
  const kept: TagEvidence[] = [];
  const dropped: DroppedTag[] = [];

  for (const [key, value] of Object.entries(aiReview)) {
    if (!isRefField(key) || !Array.isArray(value)) {
      continue;
    }

    const keptIds: string[] = [];
    for (const id of value as string[]) {
      const evidence = evidenceList.find((e) => e.field === key && e.id === id);
      if (!evidence) {
        dropped.push({ field: key, id, reason: "no_evidence" });
        continue;
      }

      if (!quoteAppearsIn(evidence.quote, haystack)) {
        dropped.push({
          field: key,
          id,
          reason: "quote_not_found",
          quote: evidence.quote,
        });
        continue;
      }

      if (evidence.confidence === "low") {
        dropped.push({
          field: key,
          id,
          reason: "low_confidence",
          quote: evidence.quote,
        });
        continue;
      }

      kept.push(evidence);
      keptIds.push(id);
    }
    result[key] = keptIds;
  }

  if (dropped.length > 0) {
    logger.info("applyEvidenceCheck:dropped_tags", { dropped });
  }

  return { review: result as T, evidence: { kept, dropped } };
}

type MessageConfig = {
  model: Model;
  maxTokens: number;
  thinking: ThinkingConfigParam;
  outputSchema: z.ZodObject;
  effort: OutputConfig["effort"];
};

const messageConfigDefaults: MessageConfig = {
  thinking: { type: "adaptive" },
  model: "claude-sonnet-5",
  // Adaptive thinking and the per-tag evidence quotes share this budget. At
  // 4000, 18 of 50 benchmark reviews were cut off mid-output (max_tokens).
  maxTokens: 16000,
  outputSchema: zDefaultReview,
  effort: "high",
};

function getMessageConfig(docType: InternetResourceType): MessageConfig {
  const configDefaults = messageConfigDefaults;

  switch (docType) {
    case "app":
      return {
        ...configDefaults,
        outputSchema: getOutputSchemaForDocType(docType),
      };
    case "crisisResource":
      return {
        ...configDefaults,
        model: "claude-opus-4-7",
        outputSchema: getOutputSchemaForDocType(docType),
      };
    case "essentialService":
      return {
        ...configDefaults,
        model: "claude-opus-4-7",
        outputSchema: getOutputSchemaForDocType(docType),
      };
    case "article":
    case "blog":
    case "book":
    case "community":
    case "course":
    case "externalOrg":
    case "forum":
    case "listicle":
    case "memorial":
    case "peerSupport":
    case "podcast":
    case "podcastEpisode":
    case "printedMaterial":
    case "story":
    case "supportGroup":
    case "therapyResource":
    case "video":
    case "webinar":
      return configDefaults;
  }
}

export type AiReviewUsage = {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
};

export type AiReviewResult = {
  review: AiReview | null;
  usage: AiReviewUsage | undefined;
  failureReason?: string;
  /** True when the model reported the fetched content isn't the resource. */
  contentIncomplete?: boolean;
  evidence?: EvidenceCheck;
};

/**
 * Sends the existing doc and fetched content to Claude and returns the parsed
 * structured-output review along with token usage, or `review: null` plus a
 * `failureReason` if the model failed to produce a valid response. The system
 * prompt is marked for ephemeral caching since it's large and identical across
 * docs of the same type within a run.
 *
 * @param env
 * @param doc
 * @param content
 * @param refDocs
 * @param options `model` overrides the per-type model (used by the dry run
 *   to compare models on the same pages)
 * @returns
 */
export async function getAiReview(
  env: Env,
  doc: SanityDocument,
  content: string,
  refDocs: Record<TaxonomyRefField, RefDoc[]>,
  options: { model?: Model } = {},
): Promise<AiReviewResult> {
  const client = getClaudeClient(env);
  const { _createdAt, _id, _rev, _updatedAt, ...restDoc } = doc;

  const messageConfig = getMessageConfig(doc._type as InternetResourceType);
  const systemPrompt = getSystemPrompt(
    doc._type as InternetResourceType,
    refDocs,
  );

  const response = await client.messages.parse({
    model: options.model ?? messageConfig.model,
    max_tokens: messageConfig.maxTokens,
    thinking: messageConfig.thinking,
    output_config: {
      format: zodOutputFormat(messageConfig.outputSchema),
      effort: messageConfig.effort,
    },
    system: [
      {
        type: "text",
        text: systemPrompt,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [{ role: "user", content: getUserMessage(restDoc, content) }],
  });

  const usage: AiReviewUsage = {
    input: response.usage.input_tokens,
    output: response.usage.output_tokens,
    cacheCreation: response.usage.cache_creation_input_tokens ?? 0,
    cacheRead: response.usage.cache_read_input_tokens ?? 0,
  };

  logger.info("getAiReview:token_usage", {
    docId: doc._id,
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheCreationTokens: usage.cacheCreation,
    cacheReadTokens: usage.cacheRead,
    contentChars: content.length,
  });

  const parsed = response.parsed_output;
  if (!parsed) {
    logger.warn("getAiReview:fail", {
      docId: doc._id,
      stopReason: response.stop_reason,
    });

    return {
      review: null,
      usage,
      failureReason: `parse_failed: ${response.stop_reason}`,
    };
  }

  if ((parsed as AiReview).contentIncomplete === true) {
    return { review: null, usage, contentIncomplete: true };
  }

  const validParsed = getValidAiReview<AiReview>(parsed as AiReview, refDocs);
  const checked = applyEvidenceCheck(validParsed, content);

  return { review: checked.review, usage, evidence: checked.evidence };
}
