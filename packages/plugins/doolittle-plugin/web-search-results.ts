import type { ActionResult } from "@elizaos/core";

type WebSearchResult = {
  title?: unknown;
  publishDate?: unknown;
  url?: unknown;
  excerpt?: unknown;
  excerpts?: unknown;
  snippet?: unknown;
};

export function cleanSearchText(value: string, maxChars: number): string {
  const clean = value
    .replace(/<[^>]*>/g, " ")
    .replace(/[`*_>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

export function safeResultUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

export function webSearchFallbackText(
  query: string,
  result: ActionResult,
): string | undefined {
  if (!result.success || typeof result.text !== "string") return undefined;
  let parsedResults: unknown[] | undefined;
  try {
    const parsed = JSON.parse(result.text) as { results?: unknown };
    if (Array.isArray(parsed.results)) {
      parsedResults = parsed.results;
    }
  } catch {
    // Current Eliza search providers return a complete payload. Unstructured
    // provider text belongs to the SDK's synthesis path.
    return undefined;
  }
  if (!parsedResults?.length) return undefined;
  const rows = parsedResults.slice(0, 5).flatMap((candidate, index) => {
    if (!candidate || typeof candidate !== "object") return [];
    const item = candidate as WebSearchResult;
    const url = safeResultUrl(item.url);
    const rawTitle =
      typeof item.title === "string"
        ? item.title
        : url
          ? new URL(url).hostname
          : `Result ${index + 1}`;
    const title = cleanSearchText(rawTitle, 120).replace(/[\\[\]]/gu, "\\$&");
    const rawExcerpt = Array.isArray(item.excerpts)
      ? (item.excerpts.find(
          (excerpt): excerpt is string => typeof excerpt === "string",
        ) ?? "")
      : typeof item.excerpt === "string"
        ? item.excerpt
        : typeof item.snippet === "string"
          ? item.snippet
          : "";
    const excerpt = cleanSearchText(rawExcerpt, 320).replace(
      /[\\[\]]/gu,
      "\\$&",
    );
    const heading = url
      ? `${index + 1}. [${title}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`
      : `${index + 1}. ${title}`;
    const date =
      typeof item.publishDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/u.test(item.publishDate)
        ? ` · ${item.publishDate}`
        : "";
    return [`${heading}${date}${excerpt ? `\n   ${excerpt}` : ""}`];
  });
  if (rows.length === 0) return undefined;
  const label = result.data?.provider === "exa" ? "Exa" : "Web";
  const cost = result.data?.costUsd;
  const receipt =
    label === "Exa" && typeof cost === "number" && Number.isFinite(cost)
      ? `\n\nExa search cost · $${cost}`
      : "";
  const title = cleanSearchText(query, 160).replace(/[\\[\]]/gu, "\\$&");
  return `### ${label} results for “${title}”\n\n${rows.join("\n\n")}${receipt}`;
}
