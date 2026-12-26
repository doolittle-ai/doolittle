import { type ComponentProps, useRef } from "react";
import type { CodeEditor as FullEditor } from "./CodeEditor";

// Keep the same document ownership and save path when Monaco is omitted.
export function CodeEditor({
  active = true,
  ariaLabel,
  disabled,
  onChange,
  onSave,
  onEditorStateChange,
  path,
  language,
  value,
  wordWrap,
}: ComponentProps<typeof FullEditor>) {
  const version = useRef(1);
  function publish(input: HTMLTextAreaElement) {
    if (!active || !onEditorStateChange) return;
    const cursor = input.value.slice(0, input.selectionStart).split("\n");
    onEditorStateChange({
      path,
      uri: `untitled:${encodeURIComponent(path)}`,
      language: language.id,
      content: input.value,
      version: version.current,
      focused: document.activeElement === input,
      cursor: { line: cursor.length, column: (cursor.at(-1)?.length ?? 0) + 1 },
      visibleRanges: [],
    });
  }
  return (
    <textarea
      aria-label={ariaLabel ?? `Edit ${path}`}
      className="h-full w-full resize-none bg-transparent p-3 font-mono text-sm"
      value={value}
      readOnly={disabled}
      spellCheck={false}
      wrap={wordWrap ? "soft" : "off"}
      onChange={(event) => {
        version.current++;
        onChange(event.currentTarget.value);
        publish(event.currentTarget);
      }}
      onFocus={(event) => publish(event.currentTarget)}
      onBlur={(event) => publish(event.currentTarget)}
      onSelect={(event) => publish(event.currentTarget)}
      onKeyDown={(event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!disabled) onSave();
        }
      }}
    />
  );
}
