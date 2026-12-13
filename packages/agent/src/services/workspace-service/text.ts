// A JS substring may keep its entire source string alive. Copy only the
// retained portion. UTF-16 preserves code units even at a split surrogate.
export function copyWorkspaceExcerpt(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}
