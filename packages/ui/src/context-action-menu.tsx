import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@elizaos/ui/dropdown-menu";
import {
  type ComponentPropsWithRef,
  cloneElement,
  createContext,
  Fragment,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

export interface ContextAction {
  id: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  destructive?: boolean;
  shortcut?: string;
  separatorBefore?: boolean;
}

export interface ContextActionMenuProps {
  label: string;
  items: readonly ContextAction[];
  children: ReactNode;
  /** A dedicated overflow button: do not reuse a primary-action button. */
  trigger?: ReactElement<OverflowTriggerProps>;
  /** Use `slot` with ContextActionTriggerSlot to place the button in existing chrome. */
  triggerPlacement?: "end" | "slot";
  scopeKey?: string;
  disabled?: boolean;
  /** Defaults to display:contents so existing row/tab geometry is unchanged. */
  className?: string;
}

type OverflowTriggerProps = Pick<
  HTMLAttributes<HTMLElement>,
  | "onClick"
  | "onKeyDown"
  | "aria-label"
  | "aria-haspopup"
  | "aria-expanded"
  | "aria-controls"
> & { disabled?: boolean };

/**
 * Shared visible menu-button affordance for row and surface actions. The menu
 * supplies its accessible name and popup state when composing the trigger.
 */
export function ContextActionOverflowTrigger({
  className = "",
  children,
  density = "default",
  type = "button",
  ...props
}: ComponentPropsWithRef<"button"> & {
  density?: "default" | "compact";
}) {
  return (
    <button
      {...props}
      className={[
        "dl-context-action-trigger",
        density === "compact" ? "dl-context-action-trigger--compact" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      type={type}
    >
      {children ?? (
        <svg
          aria-hidden="true"
          className="dl-context-action-trigger-icon"
          fill="currentColor"
          focusable="false"
          viewBox="0 0 16 16"
        >
          <circle cx="3" cy="8" r="1.35" />
          <circle cx="8" cy="8" r="1.35" />
          <circle cx="13" cy="8" r="1.35" />
        </svg>
      )}
    </button>
  );
}

const OverflowTriggerContext = createContext<ReactElement | null>(null);

/** Places the owning menu's visible trigger inside existing headers or toolbars. */
export function ContextActionTriggerSlot() {
  return useContext(OverflowTriggerContext);
}

interface MenuAnchor {
  x: number;
  y: number;
}

const NATIVE_CONTEXT_SELECTOR =
  "input,textarea,select,[contenteditable]:not([contenteditable=false]),a[href],.monaco-editor,.xterm,iframe,webview,[data-native-context-menu]";
const FOCUSABLE_SELECTOR =
  "button:not(:disabled),summary,a[href],input:not(:disabled),textarea:not(:disabled),select:not(:disabled),[tabindex]";

/**
 * One action list for pointer, keyboard and visible overflow access.
 * Runtime effects remain owned by the caller; this composition only presents
 * official SDK menu primitives and never intercepts native editing surfaces.
 */
export function ContextActionMenu({
  label,
  items,
  children,
  trigger,
  triggerPlacement = "end",
  scopeKey,
  disabled = false,
  className = "contents",
}: ContextActionMenuProps) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(true);
  const latestRef = useRef({ items, disabled, scopeKey });
  latestRef.current = { items, disabled, scopeKey };
  const contentId = useId();
  const openScopeRef = useRef(scopeKey);
  const invokerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // React clears object refs while removing the portal, although menu focus
  // can still be inside that detached subtree. Keep the last content node only long
  // enough to distinguish this menu from focus intentionally moved elsewhere.
  const setContentRef = useCallback((node: HTMLDivElement | null) => {
    if (node) contentRef.current = node;
  }, []);
  const entryFocus = useRef<"first" | "last" | null>(null);
  const enabled = !disabled && items.length > 0;

  useEffect(() => {
    if (!enabled || openScopeRef.current !== scopeKey) setAnchor(null);
  }, [enabled, scopeKey]);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = Boolean(anchor);
    if (!wasOpen || anchor) return;
    const invoker = invokerRef.current;
    const menuNode = contentRef.current;
    contentRef.current = null;
    invokerRef.current = null;
    if (!restoreFocusRef.current || !invoker?.isConnected) return;
    const active = invoker.ownerDocument.activeElement;
    // Menu-item focus drops to the body when the portal unmounts. Restore it
    // to the visible invoker, but never steal focus an action intentionally
    // moved to another editor, dialog or control.
    const activeInMenu =
      active instanceof HTMLElement && Boolean(menuNode?.contains(active));
    if (!active || active === invoker.ownerDocument.body || activeInMenu) {
      invoker.focus({ preventScroll: true });
    }
  }, [anchor]);

  useEffect(() => {
    if (!anchor) return;
    const wrapper = wrapperRef.current;
    const document = wrapper?.ownerDocument;
    if (!wrapper || !document) return;
    const invoker = invokerRef.current;
    const Observer = document.defaultView?.MutationObserver;
    if (!Observer) return;
    const observer = new Observer(() => {
      if (!wrapper.isConnected || (invoker && !invoker.isConnected)) {
        restoreFocusRef.current = false;
        setAnchor(null);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [anchor]);

  function invokingElement(target: Element) {
    const wrapper = wrapperRef.current;
    const nearest = target.closest<HTMLElement>(FOCUSABLE_SELECTOR);
    if (nearest && wrapper?.contains(nearest)) return nearest;
    const active = target.ownerDocument.activeElement;
    if (active instanceof HTMLElement && wrapper?.contains(active))
      return active;
    return wrapper?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? null;
  }

  function show(
    x: number,
    y: number,
    invoker: HTMLElement | null,
    focus: "first" | "last" | null = null,
  ) {
    if (!enabled) return;
    openScopeRef.current = scopeKey;
    restoreFocusRef.current = true;
    invokerRef.current = invoker;
    entryFocus.current = focus;
    setAnchor({ x, y });
  }

  function contextTarget(
    event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>,
  ) {
    const target = event.target;
    if (
      event.defaultPrevented ||
      !enabled ||
      !(target instanceof Element) ||
      !event.currentTarget.contains(target) ||
      target.closest(NATIVE_CONTEXT_SELECTOR) ||
      target.ownerDocument.getSelection()?.toString()
    ) {
      return null;
    }
    return target;
  }

  function onContextMenu(event: MouseEvent<HTMLDivElement>) {
    const target = contextTarget(event);
    if (!target) return;
    event.preventDefault();
    show(event.clientX, event.clientY, invokingElement(target));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.key !== "ContextMenu" &&
      !(event.key === "F10" && event.shiftKey)
    ) {
      return;
    }
    const target = contextTarget(event);
    if (!target) return;
    event.preventDefault();
    const bounds = target.getBoundingClientRect();
    show(bounds.left, bounds.bottom, invokingElement(target), "first");
  }

  const baseTrigger = trigger ?? <ContextActionOverflowTrigger />;
  const overflowTrigger = cloneElement(baseTrigger, {
    "aria-label": baseTrigger.props["aria-label"] ?? label,
    "aria-haspopup": "menu",
    "aria-expanded": Boolean(anchor),
    "aria-controls": anchor ? contentId : undefined,
    disabled: !enabled || baseTrigger.props.disabled,
    onClick: (event: MouseEvent<HTMLElement>) => {
      baseTrigger.props.onClick?.(event);
      if (event.defaultPrevented || !enabled) return;
      if (anchor) {
        setAnchor(null);
        return;
      }
      const bounds = event.currentTarget.getBoundingClientRect();
      show(
        bounds.left,
        bounds.bottom,
        event.currentTarget,
        event.detail === 0 ? "first" : null,
      );
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      baseTrigger.props.onKeyDown?.(event);
      if (
        event.defaultPrevented ||
        !enabled ||
        (event.key !== "ArrowDown" && event.key !== "ArrowUp")
      ) {
        return;
      }
      // Menu-button keyboard access does not depend on macOS-unavailable
      // ContextMenu or Shift+F10 keys. Enter/Space activate the button
      // natively; arrows explicitly open the menu in reading direction.
      event.preventDefault();
      if (anchor) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      show(
        bounds.left,
        bounds.bottom,
        event.currentTarget,
        event.key === "ArrowUp" ? "last" : "first",
      );
    },
  });

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Delegates context access from existing child controls without adding a competing role or tab stop. */}
      <div
        className={className}
        data-context-action-menu=""
        data-doolittle-context-menu={enabled ? "custom" : undefined}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        ref={wrapperRef}
        role="presentation"
      >
        <OverflowTriggerContext.Provider value={overflowTrigger}>
          {children}
        </OverflowTriggerContext.Provider>
        {triggerPlacement === "end" ? overflowTrigger : null}
      </div>
      {/* Keep the row mounted across opens. Only the active menu needs
          a positioning context, portal and action items. */}
      {anchor && (
        <DropdownMenu
          modal={false}
          open
          onOpenChange={(next) => {
            if (!next) setAnchor(null);
          }}
        >
          <DropdownMenuPortal>
            <DropdownMenuTrigger asChild>
              <button
                aria-hidden="true"
                className="dl-action-menu-anchor"
                style={{ left: anchor.x, top: anchor.y }}
                tabIndex={-1}
                type="button"
              />
            </DropdownMenuTrigger>
          </DropdownMenuPortal>
          <DropdownMenuContent
            align="start"
            aria-label={label}
            aria-labelledby={undefined}
            avoidCollisions
            className="dl-action-menu"
            collisionPadding={12}
            id={contentId}
            // The popup mounts after the opening keydown, so Radix hasn't
            // observed keyboard input yet. Handle only that initial focus.
            onFocus={(event) => {
              if (event.target !== event.currentTarget || !entryFocus.current)
                return;
              const enabledItems =
                event.currentTarget.querySelectorAll<HTMLElement>(
                  '[role="menuitem"]:not([data-disabled])',
                );
              const index =
                entryFocus.current === "last" ? enabledItems.length - 1 : 0;
              entryFocus.current = null;
              const item = enabledItems[index];
              if (!item) return;
              item.focus({ preventScroll: true });
              // Popper sets the scrollable height after focus. Reveal the
              // selection once positioned, unless focus has already moved.
              item.ownerDocument.defaultView?.requestAnimationFrame(() => {
                if (item.ownerDocument.activeElement === item) {
                  item.scrollIntoView?.({ block: "nearest" });
                }
              });
            }}
            // The closing effect restores the actual invoker. Prevent Radix
            // from moving focus to the invisible positioning anchor later.
            onCloseAutoFocus={(event) => event.preventDefault()}
            onInteractOutside={(event) => {
              const target = event.target;
              if (
                target instanceof Element &&
                target
                  .closest("[aria-controls]")
                  ?.getAttribute("aria-controls") === contentId
              ) {
                // Only the overflow button toggles the menu on click. A row
                // that opened it via right-click is an ordinary outside click.
                event.preventDefault();
                return;
              }
              restoreFocusRef.current = false;
            }}
            ref={setContentRef}
            onKeyDownCapture={(event) => {
              if (event.key !== "Tab") return;
              // Resume native Tab order at the invoker instead of inside the portal.
              event.stopPropagation();
              restoreFocusRef.current = false;
              setAnchor(null);
              invokerRef.current?.focus({ preventScroll: true });
            }}
            sideOffset={0}
          >
            {items.map((item) => (
              <Fragment key={item.id}>
                {item.separatorBefore ? (
                  <DropdownMenuSeparator className="dl-action-menu-separator" />
                ) : null}
                <DropdownMenuItem
                  className="dl-action-menu-item"
                  data-destructive={item.destructive || undefined}
                  disabled={item.disabled}
                  onSelect={(event) => {
                    const latest = latestRef.current;
                    const action = latest.items.find(
                      (entry) => entry.id === item.id,
                    );
                    if (
                      latest.disabled ||
                      latest.scopeKey !== openScopeRef.current ||
                      !action ||
                      action.disabled
                    ) {
                      event.preventDefault();
                      setAnchor(null);
                      return;
                    }
                    action.onSelect();
                  }}
                >
                  <span>{item.label}</span>
                  {item.shortcut ? (
                    <DropdownMenuShortcut className="dl-action-menu-shortcut">
                      {item.shortcut}
                    </DropdownMenuShortcut>
                  ) : null}
                </DropdownMenuItem>
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}
