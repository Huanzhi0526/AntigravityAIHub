/**
 * Incremental DOM patcher that preserves active inputs, IME composition,
 * text selection, keyboard focus, <details open> state, and scroll offsets
 * across background polling updates.
 */

export interface PatchOptions {
  preserveScroll?: boolean;
  preserveFocus?: boolean;
  focusSelector?: string | null;
  isComposing?: boolean;
  protectFocusedSubtree?: boolean;
}

interface SavedSelection {
  start: number | null;
  end: number | null;
  direction: "forward" | "backward" | "none" | null;
}

interface ScrollSnapshot {
  key: string;
  top: number;
  left: number;
}

function getElementKey(el: Element): string | null {
  if (el.id) {
    return `#${el.id}`;
  }
  const key = el.getAttribute("data-patch-key");
  if (key) {
    return `k:${key}`;
  }
  const testId = el.getAttribute("data-testid");
  if (testId) {
    return `t:${testId}`;
  }
  return null;
}

function captureScrollSnapshots(root: HTMLElement): ScrollSnapshot[] {
  const snapshots: ScrollSnapshot[] = [];
  const candidates = root.querySelectorAll<HTMLElement>("[data-scroll-key], .view");
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i]!;
    if (el.scrollTop === 0 && el.scrollLeft === 0) {
      continue;
    }
    const key =
      el.getAttribute("data-scroll-key") ??
      (el.id ? `#${el.id}` : el.classList.contains("view") ? ".view" : `idx:${i}`);
    snapshots.push({ key, top: el.scrollTop, left: el.scrollLeft });
  }
  return snapshots;
}

function restoreScrollSnapshots(root: HTMLElement, snapshots: ScrollSnapshot[]): void {
  for (const snap of snapshots) {
    let target: HTMLElement | null = null;
    if (snap.key.startsWith("#")) {
      target = root.querySelector<HTMLElement>(snap.key);
    } else if (snap.key === ".view") {
      target = root.querySelector<HTMLElement>(".view");
    } else if (!snap.key.startsWith("idx:")) {
      target = root.querySelector<HTMLElement>(`[data-scroll-key="${CSS.escape(snap.key)}"]`);
    }
    if (target) {
      target.scrollTop = snap.top;
      target.scrollLeft = snap.left;
    }
  }
}

export function buildFocusSelector(root: HTMLElement, active: HTMLElement | null): string | null {
  if (!active || !root.contains(active)) {
    return null;
  }
  if (active.id) {
    return `#${CSS.escape(active.id)}`;
  }
  const policyField = active.dataset.policyField;
  if (policyField) {
    return `[data-policy-field="${CSS.escape(policyField)}"]`;
  }
  const action = active.dataset.action;
  const projectId = active.dataset.projectId;
  if (action === "select-project" && projectId) {
    return `[data-action="select-project"][data-project-id="${CSS.escape(projectId)}"]`;
  }
  const proposalId = active.dataset.proposalId;
  if (action && proposalId) {
    return `[data-action="${CSS.escape(action)}"][data-proposal-id="${CSS.escape(proposalId)}"]`;
  }
  const draftId = active.dataset.draftId;
  if (action === "aistudio-reopen-draft" && draftId) {
    return `[data-action="aistudio-reopen-draft"][data-draft-id="${CSS.escape(draftId)}"]`;
  }
  const handoffImportRef = active.dataset.handoffImportRef;
  if (handoffImportRef) {
    return `[data-handoff-import-ref="${CSS.escape(handoffImportRef)}"]`;
  }
  const handoffRef = active.dataset.handoffRef;
  if (action && handoffRef) {
    return `[data-action="${CSS.escape(action)}"][data-handoff-ref="${CSS.escape(handoffRef)}"]`;
  }
  const toolId = active.dataset.toolId;
  if (action && toolId) {
    return `[data-action="${CSS.escape(action)}"][data-tool-id="${CSS.escape(toolId)}"]`;
  }
  const jobId = active.dataset.jobId;
  const runtimeId = active.dataset.runtimeId;
  if (action && runtimeId) {
    return `[data-action="${CSS.escape(action)}"][data-runtime-id="${CSS.escape(runtimeId)}"]`;
  }
  const stepId = active.dataset.stepId;
  const artifactId = active.dataset.artifactId;
  if (action && jobId && artifactId) {
    return `[data-action="${CSS.escape(action)}"][data-job-id="${CSS.escape(
      jobId,
    )}"][data-artifact-id="${CSS.escape(artifactId)}"]`;
  }
  if (action && jobId && stepId) {
    return `[data-action="${CSS.escape(action)}"][data-job-id="${CSS.escape(
      jobId,
    )}"][data-step-id="${CSS.escape(stepId)}"]`;
  }
  if (action && jobId) {
    return `[data-action="${CSS.escape(action)}"][data-job-id="${CSS.escape(jobId)}"]`;
  }
  const planId = active.dataset.planId;
  if (action && planId) {
    return `[data-action="${CSS.escape(action)}"][data-plan-id="${CSS.escape(planId)}"]`;
  }
  const tab = active.dataset.tab;
  if (action && tab) {
    return `[data-action="${CSS.escape(action)}"][data-tab="${CSS.escape(tab)}"]`;
  }
  const section = active.dataset.section;
  if (action && section) {
    return `[data-action="${CSS.escape(action)}"][data-section="${CSS.escape(section)}"]`;
  }
  if (action) {
    return `[data-action="${CSS.escape(action)}"]`;
  }
  return null;
}

function captureSelection(el: HTMLElement | null): SavedSelection | null {
  if (!el) return null;
  if (el instanceof HTMLTextAreaElement) {
    return {
      start: el.selectionStart,
      end: el.selectionEnd,
      direction: el.selectionDirection,
    };
  }
  if (
    el instanceof HTMLInputElement &&
    (el.type === "text" ||
      el.type === "search" ||
      el.type === "url" ||
      el.type === "email" ||
      el.type === "password" ||
      el.type === "tel")
  ) {
    try {
      return {
        start: el.selectionStart,
        end: el.selectionEnd,
        direction: el.selectionDirection,
      };
    } catch {
      return null;
    }
  }
  return null;
}

function restoreSelection(el: HTMLElement, selection: SavedSelection | null): void {
  if (!selection || selection.start === null || selection.end === null) {
    return;
  }
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    try {
      const maxLen = el.value.length;
      const start = Math.max(0, Math.min(selection.start, maxLen));
      const end = Math.max(0, Math.min(selection.end, maxLen));
      el.setSelectionRange(start, end, selection.direction ?? "none");
    } catch {
      // Non-selectable input type; ignore cleanly.
    }
  }
}

function isEditableFormControl(el: Element): el is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  );
}

function syncAttributes(
  liveEl: Element,
  nextEl: Element,
  options: { preserveValue: boolean; preserveDetailsOpen: boolean },
): void {
  const isFormControl = isEditableFormControl(liveEl);

  // Remove stale attributes
  for (let i = liveEl.attributes.length - 1; i >= 0; i -= 1) {
    const attr = liveEl.attributes[i]!;
    if (options.preserveDetailsOpen && liveEl.tagName === "DETAILS" && attr.name === "open") {
      continue;
    }
    if (options.preserveValue && isFormControl && (attr.name === "value" || attr.name === "checked")) {
      continue;
    }
    if (!nextEl.hasAttribute(attr.name)) {
      liveEl.removeAttribute(attr.name);
    }
  }

  // Add / update changed attributes
  for (let i = 0; i < nextEl.attributes.length; i += 1) {
    const attr = nextEl.attributes[i]!;
    if (options.preserveDetailsOpen && liveEl.tagName === "DETAILS" && attr.name === "open") {
      continue;
    }
    if (options.preserveValue && isFormControl && (attr.name === "value" || attr.name === "checked")) {
      continue;
    }
    if (liveEl.getAttribute(attr.name) !== attr.value) {
      liveEl.setAttribute(attr.name, attr.value);
    }
  }

  // Sync live form control properties when NOT actively edited
  if (!options.preserveValue) {
    if (liveEl instanceof HTMLInputElement && nextEl instanceof HTMLInputElement) {
      if (liveEl.type === "checkbox" || liveEl.type === "radio") {
        if (liveEl.checked !== nextEl.checked) {
          liveEl.checked = nextEl.checked;
        }
      } else if (liveEl.value !== nextEl.value) {
        liveEl.value = nextEl.value;
      }
    } else if (liveEl instanceof HTMLTextAreaElement && nextEl instanceof HTMLTextAreaElement) {
      if (liveEl.value !== nextEl.value) {
        liveEl.value = nextEl.value;
      }
    } else if (liveEl instanceof HTMLSelectElement && nextEl instanceof HTMLSelectElement) {
      if (liveEl.value !== nextEl.value) {
        liveEl.value = nextEl.value;
      }
    }
  }
}

function canMorphNodes(liveNode: Node, nextNode: Node): boolean {
  if (liveNode.nodeType !== nextNode.nodeType) {
    return false;
  }
  if (liveNode.nodeType === Node.ELEMENT_NODE && nextNode.nodeType === Node.ELEMENT_NODE) {
    const liveEl = liveNode as Element;
    const nextEl = nextNode as Element;
    if (liveEl.tagName !== nextEl.tagName) {
      return false;
    }
    const liveKey = getElementKey(liveEl);
    const nextKey = getElementKey(nextEl);
    if (liveKey && nextKey && liveKey !== nextKey) {
      return false;
    }
    if (liveEl instanceof HTMLInputElement && nextEl instanceof HTMLInputElement) {
      if (liveEl.type !== nextEl.type) {
        return false;
      }
    }
  }
  return true;
}

function morphNode(
  liveNode: Node,
  nextNode: Node,
  activeEl: Element | null,
  protectFocusedSubtree: boolean,
): void {
  if (liveNode.nodeType === Node.TEXT_NODE && nextNode.nodeType === Node.TEXT_NODE) {
    if (liveNode.textContent !== nextNode.textContent) {
      liveNode.textContent = nextNode.textContent;
    }
    return;
  }

  if (liveNode.nodeType !== Node.ELEMENT_NODE || nextNode.nodeType !== Node.ELEMENT_NODE) {
    return;
  }

  const liveEl = liveNode as Element;
  const nextEl = nextNode as Element;
  const shouldProtectSubtree =
    protectFocusedSubtree &&
    activeEl !== null &&
    isEditableFormControl(activeEl) &&
    (liveEl === activeEl || liveEl.contains(activeEl));

  // Protect focused editable form controls completely from value/children overwrites
  if (isEditableFormControl(liveEl) && liveEl === activeEl && protectFocusedSubtree) {
    syncAttributes(liveEl, nextEl, {
      preserveValue: true,
      preserveDetailsOpen: true,
    });
    if (nextEl.tagName === "INPUT" && (nextEl as HTMLInputElement).type === "checkbox") {
      // Keep live DOM .checked aligned on explicit user-driven toggle renders
      if (liveEl instanceof HTMLInputElement && liveEl.checked !== (nextEl as HTMLInputElement).checked) {
        liveEl.checked = (nextEl as HTMLInputElement).checked;
      }
    }
    return;
  }

  const preserveFormValue =
    isEditableFormControl(liveEl) &&
    ((liveEl === activeEl && protectFocusedSubtree) ||
      liveEl.getAttribute("data-preserve-value") === "true");

  syncAttributes(liveEl, nextEl, {
    preserveValue: preserveFormValue,
    preserveDetailsOpen: liveEl.tagName === "DETAILS",
  });

  // Never replace children of a textarea element (textareas hold live user text in .value)
  if (liveEl instanceof HTMLTextAreaElement) {
    return;
  }

  // If element is an SVG tree that changed, replace it atomically if innerHTML differs
  if (liveEl.namespaceURI === "http://www.w3.org/2000/svg") {
    if (liveEl.innerHTML !== nextEl.innerHTML) {
      liveEl.innerHTML = nextEl.innerHTML;
    }
    return;
  }

  // Keyed child reconciliation
  const nextChildren = Array.from(nextEl.childNodes);
  const existingKeyed = new Map<string, Element>();
  for (let i = 0; i < liveEl.childNodes.length; i += 1) {
    const child = liveEl.childNodes[i]!;
    if (child.nodeType === Node.ELEMENT_NODE) {
      const k = getElementKey(child as Element);
      if (k) {
        existingKeyed.set(k, child as Element);
      }
    }
  }

  let cursor = liveEl.firstChild;
  for (let i = 0; i < nextChildren.length; i += 1) {
    const nextChild = nextChildren[i]!;
    const nextKey = nextChild.nodeType === Node.ELEMENT_NODE ? getElementKey(nextChild as Element) : null;

    if (nextKey && existingKeyed.has(nextKey)) {
      const keyedLive = existingKeyed.get(nextKey)!;
      // An earlier insertion can displace a keyed sibling. Reattach that exact node.
      if (keyedLive !== cursor) {
        liveEl.insertBefore(keyedLive, cursor);
      }
      morphNode(keyedLive, nextChild, activeEl, protectFocusedSubtree);
      cursor = keyedLive.nextSibling;
      existingKeyed.delete(nextKey);
      continue;
    }

    if (cursor && canMorphNodes(cursor, nextChild)) {
      const liveKey = cursor.nodeType === Node.ELEMENT_NODE ? getElementKey(cursor as Element) : null;
      if (liveKey && existingKeyed.has(liveKey)) {
        // Don't clobber a keyed live node that belongs later; insert nextChild before it
        const clone = nextChild.cloneNode(true);
        liveEl.insertBefore(clone, cursor);
      } else {
        morphNode(cursor, nextChild, activeEl, protectFocusedSubtree);
        cursor = cursor.nextSibling;
      }
    } else if (cursor) {
      // Only guard an active editable input/textarea/select subtree during background polling
      if (shouldProtectSubtree && activeEl && (cursor === activeEl || cursor.contains(activeEl))) {
        cursor = cursor.nextSibling;
        continue;
      }
      const nextSibling = cursor.nextSibling;
      const clone = nextChild.cloneNode(true);
      liveEl.replaceChild(clone, cursor);
      cursor = nextSibling;
    } else {
      liveEl.appendChild(nextChild.cloneNode(true));
    }
  }

  // Remove leftover trailing children (protect active editable control subtree only on background polls)
  while (cursor) {
    const toRemove = cursor;
    cursor = cursor.nextSibling;
    if (shouldProtectSubtree && activeEl && (toRemove === activeEl || toRemove.contains(activeEl))) {
      continue;
    }
    liveEl.removeChild(toRemove);
  }
}

/**
 * Incrementally patches `rootEl` to match `nextHtml` without destroying
 * active inputs, IME composition sessions, focus, text selection, or scroll positions.
 */
export function patchDom(
  rootEl: HTMLElement,
  nextHtml: string,
  options: PatchOptions = {},
): boolean {
  if (options.isComposing) {
    return false;
  }

  const preserveScroll = options.preserveScroll !== false;
  const preserveFocus = options.preserveFocus !== false;
  const protectFocusedSubtree = options.protectFocusedSubtree === true;

  const activeBefore =
    document.activeElement instanceof HTMLElement && rootEl.contains(document.activeElement)
      ? document.activeElement
      : null;

  const savedSelector =
    options.focusSelector !== undefined
      ? options.focusSelector
      : preserveFocus
        ? buildFocusSelector(rootEl, activeBefore)
        : null;

  const savedSelection = captureSelection(activeBefore);
  const scrollSnapshots = preserveScroll ? captureScrollSnapshots(rootEl) : [];

  const template = document.createElement("template");
  template.innerHTML = nextHtml;

  const liveChildren = Array.from(rootEl.childNodes);
  const nextChildren = Array.from(template.content.childNodes);
  const existingKeyed = new Map<string, Element>();
  for (const child of liveChildren) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const k = getElementKey(child as Element);
      if (k) {
        existingKeyed.set(k, child as Element);
      }
    }
  }

  let cursor = rootEl.firstChild;
  for (let i = 0; i < nextChildren.length; i += 1) {
    const nextChild = nextChildren[i]!;
    const nextKey = nextChild.nodeType === Node.ELEMENT_NODE ? getElementKey(nextChild as Element) : null;

    if (nextKey && existingKeyed.has(nextKey)) {
      const keyedLive = existingKeyed.get(nextKey)!;
      // An earlier insertion can displace a keyed sibling. Reattach that exact node.
      if (keyedLive !== cursor) {
        rootEl.insertBefore(keyedLive, cursor);
      }
      morphNode(keyedLive, nextChild, activeBefore, protectFocusedSubtree);
      cursor = keyedLive.nextSibling;
      existingKeyed.delete(nextKey);
      continue;
    }

    if (cursor && canMorphNodes(cursor, nextChild)) {
      morphNode(cursor, nextChild, activeBefore, protectFocusedSubtree);
      cursor = cursor.nextSibling;
    } else if (cursor) {
      const nextSibling = cursor.nextSibling;
      rootEl.replaceChild(nextChild.cloneNode(true), cursor);
      cursor = nextSibling;
    } else {
      rootEl.appendChild(nextChild.cloneNode(true));
    }
  }

  while (cursor) {
    const toRemove = cursor;
    cursor = cursor.nextSibling;
    rootEl.removeChild(toRemove);
  }

  if (preserveScroll && scrollSnapshots.length > 0) {
    restoreScrollSnapshots(rootEl, scrollSnapshots);
  }

  if (options.focusSelector !== undefined && options.focusSelector !== null) {
    const explicitTarget = rootEl.querySelector<HTMLElement>(options.focusSelector);
    if (explicitTarget && !explicitTarget.hasAttribute("disabled")) {
      if (document.activeElement !== explicitTarget) {
        explicitTarget.focus({ preventScroll: true });
      }
      if (activeBefore === explicitTarget) {
        restoreSelection(explicitTarget, savedSelection);
      }
    }
  } else if (preserveFocus && activeBefore && rootEl.contains(activeBefore)) {
    if (document.activeElement !== activeBefore && !activeBefore.hasAttribute("disabled")) {
      activeBefore.focus({ preventScroll: true });
    }
    restoreSelection(activeBefore, savedSelection);
  } else if (preserveFocus && savedSelector) {
    const recovered = rootEl.querySelector<HTMLElement>(savedSelector);
    if (recovered && !recovered.hasAttribute("disabled")) {
      recovered.focus({ preventScroll: true });
      restoreSelection(recovered, savedSelection);
    }
  }

  return true;
}
