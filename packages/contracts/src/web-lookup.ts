// Keep the direct path narrow. Contextual and multi-step questions still use
// ElizaOS planning. Never construct a query from chat history or attachments.
const lookup =
  /^(?:(?:can|could|would|will) you )?(?:please )?(?:search (?:the )?(?:web|internet|online)(?: for)?|look up(?: online)?|find (?:online )?(?:sources|links|references) (?:for|on|about)|research)\s+(.+)$/iu;
const question =
  /^(?:what(?:['’]s| is| are| changed| happened)|who(?:['’]s| is| are)|which (?:is|are)|when (?:was|is)|tell me|show me|find)(?: the)? (.+)$/iu;
const currentFact =
  /^(?:(?:latest|current|newest|most recent)\b|new (?:in|with)\b|(?:official )?(?:docs|documentation|release notes) (?:for|on)\b)|\b(?:today|this week|right now)$/iu;
const contextDependent =
  /\b(?:me|my|our|your|mine|ours|we|this(?! week\b)|that|above|previous|local|localhost|private|internal|workspace|project|repo|repository|files?|folders?|commits?|emails?|inbox|messages?|chats?|conversations?|calendar|passwords?|credentials?|tokens?|secrets?|api[ -]?keys?|account|personal|history|directory|branch|clipboard|terminal|session|draft|customer|client records?|confidential)\b/iu;
const instructions =
  /\b(?:not|never|don['’]t|without|offline|no|instead|then|before you|after you|instructions?|ask|run|execute|install|write|edit|delete|send|share|summarize|compare|explain|tools?)\b/iu;
const sensitiveShape =
  /[\w-]{26,}|\d{7,}|\b(?:\d{1,3}\.){3}\d{1,3}\b|\.(?:env|internal|local)\b|\.\s|--/iu;
export function declinesWebSearch(input: string) {
  return /\b(?:(?:do not|don['’]t|never|without|avoid|stop)\s+(?:using\s+|use\s+)?(?:any\s+)?(?:the\s+)?(?:web|internet|browsing|browse|search(?:ing)?|online|exa)|no (?:web|online|internet|external) (?:tools?|search(?:es)?|lookups?|access|sources?))\b/iu.test(
    input,
  );
}

const siteFilter =
  /(?:^|\s)-?site:(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:\/[\w.-]+)*(?=\s|$)/giu;

export function publicWebQuery(input: string): string | undefined {
  if (input.length > 320 || /[\r\n]/u.test(input) || declinesWebSearch(input))
    return;
  const text = input
    .trim()
    .replace(/[.?!]+$/u, "")
    .trim();
  const direct = lookup.exec(text)?.[1];
  const topic = (direct ?? question.exec(text)?.[1])?.trim();
  if (
    !topic ||
    topic.length > 180 ||
    (!direct &&
      (!currentFact.test(topic) ||
        /^(?:current )?(?:time|date|day|status|weather|price|location|version|model|task|state)$/iu.test(
          topic,
        )))
  )
    return;
  const terms = topic.replace(siteFilter, " ");
  if (
    !/^[\p{L}\p{M}\p{N} .+'’()#-]+$/u.test(terms) ||
    !/\p{L}/u.test(terms) ||
    sensitiveShape.test(topic) ||
    contextDependent.test(topic) ||
    instructions.test(terms)
  )
    return;
  return topic;
}

export type WebEvidence = {
  query: string;
  sources: { title: string; url: string; excerpt?: string }[];
  costUsd?: number;
};

// The desktop accepts only projected source fields for the exact approved topic.
// No agent-supplied prompt, executable, headers, or raw provider result crosses.
export function approvedWebEvidence(
  value: unknown,
  query?: string,
): WebEvidence | undefined {
  if (value === undefined) return;
  const evidence = value as Partial<WebEvidence> | null;
  if (
    !query ||
    evidence?.query !== query ||
    !Array.isArray(evidence.sources) ||
    !evidence.sources.length ||
    evidence.sources.length > 5
  )
    throw new Error("Unexpected search evidence.");
  const sources = evidence.sources.map(({ title, url, excerpt }) => {
    if (
      typeof title !== "string" ||
      title.length > 180 ||
      typeof url !== "string" ||
      url.length > 2048 ||
      (excerpt !== undefined &&
        (typeof excerpt !== "string" || excerpt.length > 480))
    )
      throw new Error("Invalid search source.");
    const link = new URL(url);
    if (!/^https?:$/u.test(link.protocol) || link.username || link.password)
      throw new Error("Invalid search link.");
    return { title, url: link.href, ...(excerpt ? { excerpt } : {}) };
  });
  const cost = evidence.costUsd;
  return {
    query,
    sources,
    ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      ? { costUsd: cost }
      : {}),
  };
}
