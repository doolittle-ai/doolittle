import { escapeXml } from "../../utils/xml";

export interface IncrementalToolEvidenceItem {
  name: string;
  status: "failed" | "succeeded";
  text: string;
}

/** Each model call must stand alone. Keep the newest exact copy in this
 * request, including when two different tool calls return the same text.
 * A provider cache miss or a switch of account must never lose evidence. */
export function serializeIncrementalToolEvidence({
  items,
  maxEvidenceChars,
  maxResultChars,
  prioritizeFirst,
}: {
  items: readonly IncrementalToolEvidenceItem[];
  maxEvidenceChars: number;
  maxResultChars: number;
  prioritizeFirst?: boolean;
}): string {
  const entries = new Map<number, string>();
  const newest = new Map<string, number>();
  const shared = new Set<number>();
  // Compare original outputs, never the truncated or XML-encoded excerpts.
  const order = items.map((_, index) => index).reverse();
  if (prioritizeFirst && order.length > 1) {
    order.pop();
    order.unshift(0);
  }
  for (const index of order) {
    const text = items[index].text;
    if (text.length < 240) continue;
    const previous = newest.get(text);
    if (previous === undefined) newest.set(text, index);
    else shared.add(previous);
  }

  let remaining = maxEvidenceChars;
  for (const index of order) {
    const { name, status, text } = items[index];
    const canonical = newest.get(text);
    const start = `<tool name="${escapeXml(name)}" status="${status}"`;
    const separator = entries.size ? 1 : 0;
    const available = remaining - separator;
    let entry: string;
    if (canonical !== undefined && canonical !== index) {
      if (!entries.has(canonical)) continue;
      entry = `${start} same_output_as="${canonical + 1}"/>`;
    } else {
      const tag = shared.has(index)
        ? `${start} id="${index + 1}">`
        : `${start}>`;
      const budget = available - tag.length - "</tool>".length;
      if (budget < 1) continue;
      const excerpt = text.slice(0, maxResultChars);
      let encoded = escapeXml(excerpt);
      if (encoded.length > budget) {
        // Keep entities and tags intact when the last excerpt hits the cap.
        let clipped = "";
        for (const point of excerpt) {
          const next = escapeXml(point);
          if (clipped.length + next.length > budget) break;
          clipped += next;
        }
        if (!clipped) continue;
        encoded = clipped;
      }
      entry = `${tag}${encoded}</tool>`;
    }
    if (entry.length > available) continue;
    entries.set(index, entry);
    remaining = available - entry.length;
  }
  return items.flatMap((_, i) => entries.get(i) ?? []).join("\n");
}
