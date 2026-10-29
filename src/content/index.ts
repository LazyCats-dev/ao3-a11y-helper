import { analyzeHtml } from "../linter/index.ts";
import { createWarningPanel, type WarningPanelController } from "./warning-panel.ts";

/**
 * Selectors matching AO3's work and chapter HTML textareas on:
 * - /works/new
 * - /works/:id/edit
 * - /works/:work_id/chapters/new
 * - /works/:work_id/chapters/:id/edit
 * - /chapters/:id/edit
 */
export const AO3_WORK_TEXTAREA_SELECTOR = [
  "textarea#work_chapter_attributes_content",
  "textarea#chapter_content",
  'textarea[name="work[chapter_attributes][content]"]',
  'textarea[name="chapter[content]"]',
].join(", ");

export interface AttachOptions {
  /** Debounce interval in milliseconds for typing events. Set to 0 for synchronous updates in tests. */
  debounceMs?: number;
}

export interface AttachedInstance {
  readonly textarea: HTMLTextAreaElement;
  readonly panel: WarningPanelController;
  /** Forces an immediate accessibility check and UI update */
  runCheckNow(): void;
  /** Detaches event listeners and removes the warning panel */
  destroy(): void;
}

const attachedTextareas = new WeakMap<HTMLTextAreaElement, AttachedInstance>();

const TINYMCE_CONTAINER_SELECTOR = ".tox-tinymce, .mce-tinymce, .mceEditor";

function getEditorScope(textarea: HTMLTextAreaElement): Element | null {
  return (
    textarea.closest("fieldset") ??
    textarea.closest("form") ??
    textarea.parentElement
  );
}

function hasVisibleTinyMceContainer(textarea: HTMLTextAreaElement): boolean {
  const containers = textarea.parentElement?.querySelectorAll<HTMLElement>(
    TINYMCE_CONTAINER_SELECTOR
  );
  if (!containers || containers.length === 0) {
    return false;
  }
  return Array.from(containers).some(
    (container) => !container.hidden && container.style.display !== "none"
  );
}

/**
 * Detects whether AO3's Rich Text editor (TinyMCE) is currently active for `textarea`
 * instead of the raw HTML editor.
 */
export function isRichTextEditorActive(textarea: HTMLTextAreaElement): boolean {
  if (textarea.style.display === "none") {
    return true;
  }

  if (hasVisibleTinyMceContainer(textarea)) {
    return true;
  }

  const editorScope = getEditorScope(textarea);
  if (editorScope?.querySelector(".rtf-html-switch .rtf-link.current") != null) {
    return true;
  }

  return false;
}

/**
 * Attaches the AO3 Accessibility Helper warning panel and listeners to a single work HTML `<textarea>`.
 */
export function attachToWorkTextarea(
  textarea: HTMLTextAreaElement,
  options: AttachOptions = {}
): AttachedInstance {
  const existing = attachedTextareas.get(textarea);
  if (existing) {
    return existing;
  }

  const debounceMs = options.debounceMs ?? 200;
  const panel = createWarningPanel(textarea);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingRafId: number | null = null;
  let lastRenderedHtml: string | null = null;
  let lastRichTextMode: boolean | null = null;

  function cancelPendingAsync(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (
      pendingRafId !== null &&
      typeof globalThis.cancelAnimationFrame === "function"
    ) {
      globalThis.cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
  }

  function runCheckNow(): void {
    cancelPendingAsync();
    if (isRichTextEditorActive(textarea)) {
      lastRichTextMode = true;
      lastRenderedHtml = null;
      panel.showRichTextUnavailable();
      return;
    }

    lastRichTextMode = false;
    const rawHtml = textarea.value;
    const warnings = analyzeHtml(rawHtml);
    lastRenderedHtml = rawHtml;
    panel.update(warnings, rawHtml);
  }

  /**
   * Flushes any unrendered changes when leaving or committing the textarea,
   * without tearing down and recreating the panel DOM when `textarea.value`
   * has already been rendered (preserving keyboard focus when Tabbing into the panel).
   */
  function flushPendingCheck(): void {
    if (isRichTextEditorActive(textarea)) {
      if (lastRichTextMode === true) {
        cancelPendingAsync();
        return;
      }
      runCheckNow();
      return;
    }

    if (lastRichTextMode === false && textarea.value === lastRenderedHtml) {
      cancelPendingAsync();
      return;
    }
    runCheckNow();
  }

  function scheduleCheck(): void {
    if (isRichTextEditorActive(textarea)) {
      if (lastRichTextMode !== true) {
        runCheckNow();
      } else {
        cancelPendingAsync();
      }
      return;
    }

    if (debounceMs <= 0) {
      runCheckNow();
      return;
    }

    cancelPendingAsync();

    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (typeof globalThis.requestAnimationFrame === "function") {
        pendingRafId = globalThis.requestAnimationFrame(() => {
          pendingRafId = null;
          runCheckNow();
        });
      } else {
        runCheckNow();
      }
    }, debounceMs);
  }

  function syncEditorMode(): void {
    const richTextActive = isRichTextEditorActive(textarea);
    if (richTextActive !== lastRichTextMode) {
      runCheckNow();
    }
  }

  let modeObserver: MutationObserver | null = null;
  if (typeof MutationObserver === "function") {
    modeObserver = new MutationObserver(syncEditorMode);
    modeObserver.observe(textarea, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });
    if (textarea.parentElement) {
      modeObserver.observe(textarea.parentElement, {
        childList: true,
      });
    }
    const rtfSwitch = getEditorScope(textarea)?.querySelector(
      ".rtf-html-switch"
    );
    if (rtfSwitch) {
      modeObserver.observe(rtfSwitch, {
        attributes: true,
        subtree: true,
        attributeFilter: ["class"],
      });
    }
  }

  textarea.addEventListener("input", scheduleCheck);
  textarea.addEventListener("change", flushPendingCheck);
  textarea.addEventListener("blur", flushPendingCheck);

  // Run an initial check for pre-populated content (e.g., when editing an existing work/draft)
  runCheckNow();

  const instance: AttachedInstance = {
    textarea,
    panel,
    runCheckNow,
    destroy() {
      cancelPendingAsync();
      modeObserver?.disconnect();
      textarea.removeEventListener("input", scheduleCheck);
      textarea.removeEventListener("change", flushPendingCheck);
      textarea.removeEventListener("blur", flushPendingCheck);
      panel.destroy();
      attachedTextareas.delete(textarea);
    },
  };

  attachedTextareas.set(textarea, instance);
  return instance;
}

/**
 * Scans `root` (defaults to `document`) for AO3 work/chapter HTML textareas
 * and attaches the accessibility warning panel to each one.
 */
export function initAo3A11yHelper(
  root: ParentNode = document,
  options: AttachOptions = {}
): AttachedInstance[] {
  const elements = root.querySelectorAll<HTMLTextAreaElement>(
    AO3_WORK_TEXTAREA_SELECTOR
  );
  const instances: AttachedInstance[] = [];

  elements.forEach((textarea) => {
    instances.push(attachToWorkTextarea(textarea, options));
  });

  return instances;
}

// Automatically initialize when executed as a browser content script
if (typeof document !== "undefined" && document.body) {
  initAo3A11yHelper(document);
}
