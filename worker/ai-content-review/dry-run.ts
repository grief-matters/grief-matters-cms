/**
 * Dry run of the AI content reviewer. Runs the same fetch → review → evidence
 * check pipeline as the cron on a chosen list of resources, and writes what it
 * would change to a JSON file. It never writes to Sanity, so it is safe to run
 * against production for benchmarking.
 *
 * Usage (from the repo root, with keys in `.dev.vars` or the environment):
 *
 *   npm run ai-review-dry-run -- --ids ids.txt [--out path.json] [--gap 20000]
 *   npm run ai-review-dry-run -- id1 id2 id3
 *   npm run ai-review-dry-run -- --ids ids.txt --fetch-only
 *   npm run ai-review-dry-run -- --ids ids.txt --pages pages/ --model claude-sonnet-5-6
 *
 * `--ids` takes a file with one id per line, or a JSON array of ids.
 * `--fetch-only` checks that each page can be read, the same way the cron
 * reads it, without calling the AI: each line says `readable` or why not, with
 * the length and start of the text. Use it to vet a benchmark set cheaply.
 * `--pages <dir>` saves each page's text there as `<id>.md` the first time it
 * is fetched, and reads it back on later runs instead of fetching again, so
 * several runs see exactly the same text.
 * `--model <id>` reviews every resource with that model instead of the
 * per-type default. Each line records its token usage, and the file records
 * the totals, so runs can be compared on cost as well as tags.
 * Needs SANITY_API_AUTH_TOKEN (read access is enough) and JINA_API_KEY, plus
 * ANTHROPIC_API_KEY unless `--fetch-only` is given.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createClient } from "@sanity/client";
import type { SanityDocument } from "sanity";

import {
  taxonomyRefFields,
  type TaxonomyRefField,
} from "../../shared/internet-resource";
import { getReferenceTaxonomies } from "../sanity/client";
import type { RefDoc } from "../sanity/utils";
import { getAiReview, type AiReviewUsage, type DroppedTag } from "./ai-review";
import {
  getDocumentActionFromContentResult,
  getDocumentContent,
} from "./content";
import type { TagEvidence } from "./schema";

type FieldDiff = {
  existing: string[];
  proposed: string[];
  added: string[];
  removed: string[];
};

type DryRunLine = {
  _id: string;
  docType: string;
  title: string | null;
  resourceUrl: string | null;
  outcome:
    | "readable"
    | "reviewed"
    | "content_skipped"
    | "content_incomplete"
    | "ai_failed"
    | "not_found";
  detail?: string;
  /** Whether the page text came from the `--pages` folder or a new fetch. */
  contentSource?: "saved" | "fetched";
  usage?: AiReviewUsage;
  /** Start of the fetched content, for fetch-only runs and incomplete pages. */
  contentPreview?: string;
  contentChars?: number;
  /** Tag titles per reference field: existing, proposed and the difference. */
  fields?: Partial<Record<TaxonomyRefField, FieldDiff>>;
  tagEvidence?: TagEvidence[];
  droppedTags?: Array<DroppedTag & { title: string }>;
  proposedDescription?: string | null;
  audienceRole?: unknown;
};

/** Reads KEY=value lines from `.dev.vars`, ignoring comments and blanks. */
function readDevVars(path: string): Record<string, string> {
  if (!existsSync(path)) {
    return {};
  }
  const vars: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) {
      vars[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
  return vars;
}

/** Reads plain `KEY = value` vars from wrangler.toml so limits match the cron. */
function readWranglerVars(path: string): Record<string, string> {
  if (!existsSync(path)) {
    return {};
  }
  const vars: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)\s*=\s*([^#]*?)\s*(#.*)?$/);
    if (match) {
      vars[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
  return vars;
}

function parseArgs(argv: string[]) {
  const ids: string[] = [];
  let out = `reports/ai-review-dry-run/${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  let gapMs: number | undefined;
  let fetchOnly = false;
  let pagesDir: string | undefined;
  let model: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ids") {
      const text = readFileSync(argv[++i], "utf8").trim();
      const list: string[] = text.startsWith("[")
        ? JSON.parse(text)
        : text.split(/\s+/);
      ids.push(...list.filter(Boolean));
    } else if (arg === "--out") {
      out = argv[++i];
    } else if (arg === "--fetch-only") {
      fetchOnly = true;
    } else if (arg === "--pages") {
      pagesDir = argv[++i];
    } else if (arg === "--model") {
      model = argv[++i];
    } else if (arg === "--gap") {
      gapMs = Number(argv[++i]);
    } else {
      ids.push(arg);
    }
  }

  // Drafts are reviewed from their published version, like the cron does
  return {
    ids: [...new Set(ids.map((id) => id.replace(/^drafts\./, "")))],
    out,
    gapMs,
    fetchOnly,
    pagesDir,
    model,
  };
}

function refIds(doc: SanityDocument, field: string): string[] {
  const value = (doc as Record<string, unknown>)[field];
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((ref) => (ref as { _ref?: string })._ref)
    .filter((id): id is string => typeof id === "string");
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const { ids, out, gapMs, fetchOnly, pagesDir, model } = parseArgs(
    process.argv.slice(2),
  );
  if (ids.length === 0) {
    console.error("No resource ids given. Pass ids or --ids <file>.");
    process.exit(1);
  }

  const env = {
    ...readWranglerVars("wrangler.toml"),
    ...readDevVars(".dev.vars"),
    ...process.env,
  } as Record<string, string | undefined>;

  const requiredKeys = fetchOnly
    ? ["SANITY_API_AUTH_TOKEN", "JINA_API_KEY"]
    : ["SANITY_API_AUTH_TOKEN", "ANTHROPIC_API_KEY", "JINA_API_KEY"];
  for (const key of requiredKeys) {
    if (!env[key]) {
      console.error(`Missing ${key} (set it in .dev.vars or the environment).`);
      process.exit(1);
    }
  }

  const workerEnv = {
    ...env,
    AI_CONTENT_REVIEW_CONTENT_MIN_CHARS: Number(
      env.AI_CONTENT_REVIEW_CONTENT_MIN_CHARS ?? 600,
    ),
    AI_CONTENT_REVIEW_CONTENT_MAX_CHARS: Number(
      env.AI_CONTENT_REVIEW_CONTENT_MAX_CHARS ?? 50000,
    ),
  } as unknown as Env;
  const callGapMs = gapMs ?? Number(env.AI_REVIEW_MIN_GAP_MS ?? 0);

  // Read-only: published perspective, and this script never calls a mutation
  const sanity = createClient({
    projectId: env.SANITY_STUDIO_PROJECT_ID,
    dataset: env.SANITY_STUDIO_DATASET,
    apiVersion: env.SANITY_STUDIO_API_VERSION,
    token: env.SANITY_API_AUTH_TOKEN,
    useCdn: false,
    perspective: "published",
  });

  const taxonomies = fetchOnly ? null : await getReferenceTaxonomies(workerEnv);
  const titleById = new Map<string, string>();
  for (const docs of Object.values(taxonomies ?? {}) as RefDoc[][]) {
    for (const doc of docs) {
      titleById.set(doc._id, doc.title);
    }
  }
  const titleOf = (id: string) => titleById.get(id) ?? `(unknown ${id})`;

  const docs = await sanity.fetch<SanityDocument[]>(`*[_id in $ids]`, { ids });
  const docsById = new Map(docs.map((d) => [d._id, d]));
  const lines: DryRunLine[] = [];

  for (const [index, id] of ids.entries()) {
    const doc = docsById.get(id);
    console.log(`[${index + 1}/${ids.length}] ${id}`);
    if (!doc) {
      lines.push({
        _id: id,
        docType: "unknown",
        title: null,
        resourceUrl: null,
        outcome: "not_found",
      });
      continue;
    }

    const base = {
      _id: doc._id,
      docType: doc._type,
      title: (doc.title as string | undefined) ?? null,
      resourceUrl: (doc.resourceUrl as string | undefined) ?? null,
    };

    const pagePath = pagesDir
      ? join(pagesDir, `${doc._id.replace(/[^\w.-]/g, "_")}.md`)
      : undefined;
    let contentSource: "saved" | "fetched" = "fetched";
    let action;
    if (pagePath && existsSync(pagePath)) {
      action = {
        action: "review" as const,
        content: readFileSync(pagePath, "utf8"),
      };
      contentSource = "saved";
    } else {
      action = getDocumentActionFromContentResult(
        await getDocumentContent(workerEnv, doc),
      );
      if (pagePath && action.action === "review") {
        mkdirSync(dirname(pagePath), { recursive: true });
        writeFileSync(pagePath, action.content);
      }
    }
    if (action.action !== "review") {
      lines.push({
        ...base,
        outcome: "content_skipped",
        detail: action.detail,
      });
      continue;
    }

    if (fetchOnly || !taxonomies) {
      lines.push({
        ...base,
        outcome: "readable",
        contentSource,
        contentChars: action.content.length,
        contentPreview: action.content.slice(0, 400),
      });
      continue;
    }

    if (index > 0 && callGapMs > 0) {
      await sleep(callGapMs);
    }

    let result;
    try {
      result = await getAiReview(workerEnv, doc, action.content, taxonomies, {
        model,
      });
    } catch (error) {
      lines.push({
        ...base,
        outcome: "ai_failed",
        contentSource,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    if (result.contentIncomplete) {
      lines.push({
        ...base,
        outcome: "content_incomplete",
        contentSource,
        usage: result.usage,
        contentChars: action.content.length,
        contentPreview: action.content.slice(0, 1500),
      });
      continue;
    }
    if (result.review === null) {
      lines.push({
        ...base,
        outcome: "ai_failed",
        contentSource,
        usage: result.usage,
        detail: result.failureReason,
      });
      continue;
    }

    const review = result.review as Record<string, unknown>;
    const fields: Partial<Record<TaxonomyRefField, FieldDiff>> = {};
    for (const field of taxonomyRefFields) {
      if (!Array.isArray(review[field])) {
        continue;
      }
      const existing = refIds(doc, field);
      const proposed = review[field] as string[];
      fields[field] = {
        existing: existing.map(titleOf),
        proposed: proposed.map(titleOf),
        added: proposed.filter((x) => !existing.includes(x)).map(titleOf),
        removed: existing.filter((x) => !proposed.includes(x)).map(titleOf),
      };
    }

    lines.push({
      ...base,
      outcome: "reviewed",
      contentSource,
      usage: result.usage,
      fields,
      tagEvidence: result.evidence?.kept,
      droppedTags: result.evidence?.dropped.map((d) => ({
        ...d,
        title: titleOf(d.id),
      })),
      proposedDescription: (review.description as string | null) ?? null,
      audienceRole: review.audienceRole,
    });
  }

  const totalUsage: AiReviewUsage = {
    input: 0,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
  };
  for (const line of lines) {
    if (line.usage) {
      totalUsage.input += line.usage.input;
      totalUsage.output += line.usage.output;
      totalUsage.cacheCreation += line.usage.cacheCreation;
      totalUsage.cacheRead += line.usage.cacheRead;
    }
  }

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify(
      {
        ranAt: new Date().toISOString(),
        model: fetchOnly ? null : (model ?? "per-type default"),
        count: lines.length,
        usage: totalUsage,
        lines,
      },
      null,
      2,
    ),
  );
  console.log(
    `Wrote ${lines.length} results to ${out}. Nothing was written to Sanity.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
