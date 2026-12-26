import type { ActionResult, IAgentRuntime } from "@elizaos/core";
import { cleanSearchText, safeResultUrl } from "./web-search-results";

function failure(text: string): ActionResult {
  return {
    success: false,
    text,
    data: { actionName: "WEB_SEARCH", provider: "exa" },
  };
}

// Treat search operators as controls, never part of the paid query.
function searchTerms(input: string) {
  if (input.length > 2000)
    throw new Error("Keep the search under 2,000 characters.");
  const include = new Set<string>();
  const exclude = new Set<string>();
  const terms: string[] = [];
  let startPublishedDate: string | undefined;
  let endPublishedDate: string | undefined;
  let type: "auto" | "lite" = "auto";
  for (const word of input.trim().split(/\s+/u)) {
    const filter = /^(site|-site|after|before|mode):(.*)$/iu.exec(word);
    if (!filter) {
      terms.push(word);
      continue;
    }
    const [, name, value] = filter;
    switch (name.toLowerCase()) {
      case "site":
      case "-site": {
        const domain =
          /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[\w./~-]*)?$/iu;
        if (!domain.test(value) || /\/\.{1,2}(?:\/|$)/u.test(value))
          throw new Error(
            "Use a domain or path such as site:example.org/docs.",
          );
        const site = value.replace(/^[^/]+/u, (host) => host.toLowerCase());
        (name.startsWith("-") ? exclude : include).add(site);
        break;
      }
      case "mode":
        if (value !== "auto" && value !== "lite")
          throw new Error("Choose mode:auto or mode:lite.");
        type = value;
        break;
      default: {
        const date = new Date(value);
        if (
          !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
          !Number.isFinite(date.getTime()) ||
          date.toISOString().slice(0, 10) !== value
        )
          throw new Error(
            "Use a valid publication date, such as after:2026-01-01.",
          );
        if (name.toLowerCase() === "after")
          startPublishedDate = date.toISOString();
        else endPublishedDate = date.toISOString();
      }
    }
  }
  if (include.size && exclude.size)
    throw new Error("Use either site: or -site: filters in a single search.");
  if (
    startPublishedDate &&
    endPublishedDate &&
    startPublishedDate >= endPublishedDate
  )
    throw new Error("The after date must be earlier than the before date.");
  if (!terms.join(" ").trim())
    throw new Error("Add search terms alongside the filters.");
  return {
    query: terms.join(" "),
    type,
    startPublishedDate,
    endPublishedDate,
    ...(include.size ? { includeDomains: [...include] } : {}),
    ...(exclude.size ? { excludeDomains: [...exclude] } : {}),
  };
}

function httpFailure(response: Response) {
  switch (response.status) {
    case 400:
      return failure("Exa could not process those search terms or filters.");
    case 403:
      return failure("This Exa key does not have permission to search.");
    case 401:
      return failure("Exa rejected the API key. Check EXA_API_KEY.");
    case 402:
      return failure(
        "Exa search is out of credits or over budget. Check your Exa account.",
      );
    case 429: {
      const wait = response.headers.get("retry-after");
      if (wait && /^\d{1,6}$/.test(wait))
        return failure(`Exa rate limit reached. Retry in ${wait} seconds.`);
      break;
    }
  }
  return failure(`Exa search failed (HTTP ${response.status}).`);
}

function sources(items: unknown[]) {
  const seen = new Set<string>();
  const results = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const url = safeResultUrl(row.url);
    if (!url || url.length > 2048 || seen.has(url)) continue;
    seen.add(url);
    const title =
      typeof row.title === "string" ? cleanSearchText(row.title, 120) : "";
    const highlights = Array.isArray(row.highlights)
      ? row.highlights
          .filter((value): value is string => typeof value === "string")
          .join(" ")
      : "";
    const excerpt = cleanSearchText(highlights, 480);
    const date = row.publishedDate;
    const publishDate =
      typeof date === "string" &&
      /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(date) &&
      Number.isFinite(Date.parse(date))
        ? date.slice(0, 10)
        : undefined;
    const source = {
      url,
      title: title || new URL(url).hostname,
      excerpt,
      publishDate,
    };
    // Keep the SDK receipt parseable when the recorder enforces its text cap.
    if (JSON.stringify({ results: [...results, source] }).length > 4000)
      continue;
    results.push(source);
    if (results.length === 5) break;
  }
  return results;
}

// Five short highlights should fit comfortably. Bound the decoded stream too,
// because Content-Length can be omitted or refer to compressed bytes.
async function readResults(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 512 * 1024) {
        await reader.cancel().catch(() => undefined);
        return;
      }
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(json + decoder.decode()) as unknown;
  } catch {
    return;
  }
}

async function requestExa(
  query: string,
  apiKey: string,
): Promise<ActionResult> {
  let terms: ReturnType<typeof searchTerms>;
  try {
    terms = searchTerms(query);
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : "Check your search filters.",
    );
  }
  try {
    const response = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...terms,
        numResults: 5,
        contents: { highlights: { maxCharacters: 600 } },
      }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return httpFailure(response);
    }
    const payload = await readResults(response);
    if (
      !payload ||
      typeof payload !== "object" ||
      !("results" in payload) ||
      !Array.isArray(payload.results)
    )
      return failure("Exa returned an invalid search response.");
    const results = sources(payload.results);
    if (!results.length)
      return failure("Exa returned no usable search results.");
    const cost = "costDollars" in payload ? payload.costDollars : undefined;
    const total =
      cost && typeof cost === "object" && "total" in cost
        ? cost.total
        : undefined;
    const costUsd =
      typeof total === "number" && Number.isFinite(total) && total >= 0
        ? total
        : undefined;
    const text = JSON.stringify({ results });
    const promptData = { actionName: "WEB_SEARCH", provider: "exa", query };
    return {
      success: true,
      text,
      data: {
        ...promptData,
        value: text,
        searchType: terms.type,
        resultCount: results.length,
        ...(costUsd === undefined ? {} : { costUsd }),
      },
      promptData,
      promptDataMode: "replace-data",
    };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError")
      return failure("Exa search timed out. Try a more specific query.");
    return failure(
      "Exa search is temporarily unavailable. Check your connection and API key.",
    );
  }
}

// Share only identical requests that are still running in the same runtime.
// Forget the query and credential on settlement, including on errors.
type Pending = { apiKey: string; result: Promise<ActionResult> };
const pending = new WeakMap<IAgentRuntime, Map<string, Pending>>();

export async function searchExa(
  runtime: IAgentRuntime,
  query: string,
  apiKey: string,
) {
  let requests = pending.get(runtime);
  if (!requests) {
    requests = new Map();
    pending.set(runtime, requests);
  }
  let entry = requests.get(query);
  if (entry?.apiKey !== apiKey) {
    entry = { apiKey, result: requestExa(query, apiKey) };
    requests.set(query, entry);
  }
  try {
    return structuredClone(await entry.result);
  } finally {
    if (requests.get(query) === entry) requests.delete(query);
  }
}
