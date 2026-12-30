import { DEFAULT_BROWSER_VIEWPORT } from './browser-constants.js';
import { modifierBit, platformModifier, splitKeyCombo } from './browser-action-helpers.js';
import { formatBrowserErrorTriple } from './browser-errors.js';
import { browserKeyPressEvents } from './browser-keyboard.js';
import {
  BrowserQuerySupport,
  invalidSelectorHint,
  isInvalidSelectorMessage,
} from './browser-query.js';
import { formatSelectorCandidates } from './browser-selector-candidates.js';
import { diagnoseSelectorMiss, selectorMissRecovery } from './browser-selector-diagnostics.js';
import { isBrowserOperationInterruption } from './operation-timeout.js';
import {
  asString,
  cdp,
  clearBrowserSnapshots,
  describeUnresolvedBrowserRef,
  evaluate,
  inputCoordinate,
  inputCoordinateScale,
  invalidateBrowserObservations,
  isRecord,
  resolveBrowserSnapshotElement,
  type PageSummary,
  type Rect,
  type BrowserSessionState as SessionState,
} from './browser-state.js';
import { findReplacementNode, rebindElementRecord } from './browser-ref-rebind.js';

export abstract class BrowserActionTargetSupport extends BrowserQuerySupport {
  /** True only when the node is positively known to be disconnected from its document. */
  protected async backendNodeIsDetached(
    session: SessionState,
    backendNodeId: number,
  ): Promise<boolean> {
    let objectId: string | undefined;
    try {
      const resolved = await cdp<{ object?: { objectId?: string } }>(session, 'DOM.resolveNode', {
        backendNodeId,
      });
      objectId = resolved.object?.objectId;
      if (!objectId) return false;
      const state = await cdp<{ result?: { value?: unknown } }>(session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { return this.isConnected === true; }',
        returnByValue: true,
      });
      return state.result?.value === false;
    } catch (error) {
      if (isBrowserOperationInterruption(error)) throw error;
      // "No node with given id found": the node was collected after removal.
      return /no node with given id/iu.test(error instanceof Error ? error.message : String(error));
    } finally {
      if (objectId) {
        await cdp(session, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
      }
    }
  }

  /**
   * `rebindField`: fill/type/paste only. A ref whose node the page replaced
   * follows the editable field now in its place (see browser-ref-rebind.ts);
   * every other action reports it as STALE_ELEMENT_REF.
   */
  protected async resolveTarget(
    session: SessionState,
    input: Record<string, unknown>,
    scrollIntoView = true,
    requireCoordinates = true,
    rebindField = false,
  ): Promise<{
    x: number;
    y: number;
    contextX?: number;
    contextY?: number;
    rect?: Rect;
    backendNodeId?: number;
    virtualEditor?: boolean;
    commandSessionId?: string;
    coordinateSpace?: 'main-frame-viewport' | 'frame-local' | 'unavailable';
  }> {
    const ref = asString(input.ref);
    if (ref) {
      const allowFixtureFallback = session.snapshotAuthorityEstablished !== true;
      const retained = resolveBrowserSnapshotElement(session, ref);
      // Production refs are owned by retained snapshots so TTL/generation
      // checks cannot be bypassed by the legacy ElementMap mirror. The narrow
      // no-snapshot fallback keeps white-box provider fixtures compatible.
      const element =
        retained?.element ??
        (allowFixtureFallback ? session.elementMap.getElementByOpaqueRef(ref) : null);
      if (!element) throw new Error(describeUnresolvedBrowserRef(session, ref));
      const elementSnapshot = retained?.snapshot ?? session.snapshot;
      const requestedFrame = asString(input.frame);
      if (requestedFrame) {
        const expectedFrame = elementSnapshot?.frameRefs?.get(element.frameId ?? 'main');
        if (!expectedFrame || requestedFrame !== expectedFrame) {
          throw new Error(
            'STALE_ELEMENT_REF: element frame no longer matches the inspect snapshot',
          );
        }
      }
      if (requireCoordinates && element.coordinateSpace === 'unavailable') {
        throw new Error(
          'FRAME_COORDINATES_UNAVAILABLE: the inspected frame cannot be addressed safely by viewport coordinates',
        );
      }
      session.commandSessionId = element.commandSessionId;
      const viewport = elementSnapshot?.page.viewport ?? DEFAULT_BROWSER_VIEWPORT;
      const fullyVisible =
        element.rect.x >= 0 &&
        element.rect.y >= 0 &&
        element.rect.x + element.rect.width <= viewport.width &&
        element.rect.y + element.rect.height <= viewport.height;
      // A node the page replaced cannot be scrolled; its missing box below
      // decides between a rebind and STALE_ELEMENT_REF instead of a raw CDP error.
      const measure = async (backendNodeId: number, scroll: boolean): Promise<Rect | undefined> => {
        if (scroll) {
          try {
            await cdp(session, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
            await this.centerBackendNodeInView(session, backendNodeId);
          } catch (error) {
            if (isBrowserOperationInterruption(error)) throw error;
          }
        }
        return this.readBox(session, backendNodeId).catch((error) => {
          if (isBrowserOperationInterruption(error)) throw error;
          return undefined;
        });
      };
      let measuredRect = await measure(element.backendNodeId, scrollIntoView && !fullyVisible);
      if (!measuredRect) {
        // A framework re-render replaces the node but the old backendNodeId stays
        // resolvable as a detached node, so element actions would fail later with
        // opaque CDP errors such as "Element is not focusable". A node still in
        // the page may have been swapped for a twin painted in its place. A field
        // written by fill/type/paste follows the one field with its identity now
        // in its place; otherwise a detached ref is stale here (checked only when
        // the box read failed).
        const detached = await this.backendNodeIsDetached(session, element.backendNodeId);
        const replacement = rebindField
          ? await findReplacementNode(session, element, elementSnapshot?.page.scrollPosition)
          : undefined;
        if (replacement !== undefined) {
          rebindElementRecord(session, element, replacement);
          // The page may have scrolled since inspect: judge the replacement's own box.
          measuredRect = await measure(replacement, false);
          const offset = element.frameOffset ?? { x: 0, y: 0 };
          if (
            scrollIntoView &&
            measuredRect &&
            (measuredRect.x + offset.x < 0 ||
              measuredRect.y + offset.y < 0 ||
              measuredRect.x + offset.x + measuredRect.width > viewport.width ||
              measuredRect.y + offset.y + measuredRect.height > viewport.height)
          ) {
            measuredRect = await measure(replacement, true);
          }
        } else if (detached) {
          throw new Error(
            'STALE_ELEMENT_REF: the inspected element was replaced or removed (the page re-rendered); inspect again and use the new ref',
          );
        }
      }
      if (!measuredRect && requireCoordinates) {
        throw new Error(
          element.commandSessionId
            ? 'FRAME_COORDINATES_UNAVAILABLE: the inspected frame target could not be measured safely in the current page'
            : 'STALE_ELEMENT_REF: inspected target no longer has a live box in the current page',
        );
      }
      const frameOffset = element.frameOffset ?? { x: 0, y: 0 };
      const localRect =
        measuredRect && measuredRect.width > 0 && measuredRect.height > 0
          ? measuredRect
          : {
              ...element.rect,
              x: element.rect.x - frameOffset.x,
              y: element.rect.y - frameOffset.y,
            };
      const rect = {
        ...localRect,
        x: localRect.x + frameOffset.x,
        y: localRect.y + frameOffset.y,
      };
      return {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        contextX: localRect.x + localRect.width / 2,
        contextY: localRect.y + localRect.height / 2,
        rect,
        backendNodeId: element.backendNodeId,
        virtualEditor: element.virtualEditor,
        ...(element.coordinateSpace ? { coordinateSpace: element.coordinateSpace } : {}),
        ...(element.commandSessionId ? { commandSessionId: element.commandSessionId } : {}),
      };
    }
    const selector = asString(input.selector);
    if (selector) {
      const rect = await evaluate<Rect | null>(
        session,
        `(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return null;
        let r = element.getBoundingClientRect();
        const fullyVisible = r.x >= 0 && r.y >= 0 &&
          r.x + r.width <= innerWidth && r.y + r.height <= innerHeight;
        if (${scrollIntoView ? 'true' : 'false'} && !fullyVisible) {
          // 'instant': a page with scroll-behavior: smooth would otherwise
          // still be at its old scroll position when the box is measured.
          element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          r = element.getBoundingClientRect();
        }
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()`,
      ).catch((error: unknown) => {
        // Keep the original message (and therefore its error code); only
        // append the cause-specific advice the query path already gives.
        const message = error instanceof Error ? error.message : String(error);
        const hint = isInvalidSelectorMessage(message) ? invalidSelectorHint(selector) : undefined;
        if (!hint) throw error;
        throw new Error(`${message} ${hint}`);
      });
      if (!rect) {
        const diagnostics = await diagnoseSelectorMiss(session, selector);
        const candidates = formatSelectorCandidates(diagnostics.candidates ?? []);
        throw new Error(
          `TARGET_NOT_FOUND: selector ${JSON.stringify(selector.slice(0, 200))} did not match an element. ${selectorMissRecovery(diagnostics)}${candidates ? ` ${candidates}` : ''}`,
        );
      }
      const backendNodeId = await this.resolveSelectorBackendNode(session, selector);
      return {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        rect,
        ...(backendNodeId === undefined ? {} : { backendNodeId }),
      };
    }
    const viewport = await this.readCssViewport(session);
    const position = resolveViewportPosition(input, viewport);
    return {
      x: position.x,
      y: position.y,
      rect: { x: position.x, y: position.y, width: 1, height: 1 },
    };
  }

  protected async readCssViewport(
    session: SessionState,
  ): Promise<{ width: number; height: number }> {
    try {
      return await session.cdpHelper.getCssViewportSize();
    } catch (error) {
      if (isBrowserOperationInterruption(error)) throw error;
      const viewport = session.snapshot?.page.viewport;
      if (
        viewport &&
        Number.isFinite(viewport.width) &&
        Number.isFinite(viewport.height) &&
        viewport.width > 0 &&
        viewport.height > 0
      ) {
        return viewport;
      }
      throw new Error('VIEWPORT_UNAVAILABLE: current CSS viewport metrics are unavailable');
    }
  }

  /**
   * Resolve the form control under a main-Frame viewport point. Coordinate
   * locators are accepted by every element action, so element-only actions
   * (check/uncheck/select_option) need the DOM control the point lands on.
   * A point on a label resolves to its associated control. `input` resolves
   * any <input> so fill/type can route native value controls.
   */
  protected async resolveControlAtPoint(
    session: SessionState,
    point: { x: number; y: number },
    kind: 'checkable' | 'select' | 'input',
  ): Promise<number | undefined> {
    const evaluated = await cdp<{ result?: { objectId?: string; subtype?: string } }>(
      session,
      'Runtime.evaluate',
      {
        expression: `(() => {
          const kind = ${JSON.stringify(kind)};
          const matches = (node) => {
            if (!node) return false;
            if (kind === 'select') return node instanceof HTMLSelectElement;
            if (!(node instanceof HTMLInputElement)) return false;
            if (kind === 'input') return true;
            const type = String(node.type || '').toLowerCase();
            return type === 'checkbox' || type === 'radio';
          };
          let hit = document.elementFromPoint(${point.x}, ${point.y});
          while (hit && hit.shadowRoot) {
            const inner = hit.shadowRoot.elementFromPoint(${point.x}, ${point.y});
            if (!inner || inner === hit) break;
            hit = inner;
          }
          if (!hit) return null;
          if (matches(hit)) return hit;
          const label = hit.closest('label');
          if (label && matches(label.control)) return label.control;
          const ancestor = kind === 'select'
            ? hit.closest('select')
            : kind === 'input'
              ? hit.closest('input')
              : hit.closest('input[type="checkbox" i], input[type="radio" i]');
          if (matches(ancestor)) return ancestor;
          return null;
        })()`,
        returnByValue: false,
      },
    );
    const objectId = evaluated.result?.objectId;
    if (!objectId) return undefined;
    try {
      const described = await cdp<{ node?: { backendNodeId?: number } }>(
        session,
        'DOM.describeNode',
        { objectId },
      );
      return described.node?.backendNodeId;
    } finally {
      await cdp(session, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  private async resolveSelectorBackendNode(
    session: SessionState,
    selector: string,
  ): Promise<number | undefined> {
    const document = await cdp<{ root?: { nodeId?: number } }>(session, 'DOM.getDocument', {
      depth: 0,
      pierce: true,
    });
    const rootNodeId = document.root?.nodeId;
    if (rootNodeId === undefined) return undefined;
    const match = await cdp<{ nodeId?: number }>(session, 'DOM.querySelector', {
      nodeId: rootNodeId,
      selector,
    });
    if (match.nodeId === undefined || match.nodeId === 0) return undefined;
    const described = await cdp<{ node?: { backendNodeId?: number } }>(
      session,
      'DOM.describeNode',
      { nodeId: match.nodeId },
    );
    return described.node?.backendNodeId;
  }

  private async centerBackendNodeInView(
    session: SessionState,
    backendNodeId: number,
  ): Promise<void> {
    const resolved = await cdp<{ object?: { objectId?: string } }>(session, 'DOM.resolveNode', {
      backendNodeId,
    });
    const objectId = resolved.object?.objectId;
    if (!objectId) return;
    try {
      await cdp(session, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function () {
          this.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        }`,
        returnByValue: true,
        awaitPromise: true,
      });
    } finally {
      await cdp(session, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  protected async dispatchMouse(
    session: SessionState,
    x: number,
    y: number,
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel',
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const point = inputCoordinate(session, { x, y });
    const scale = inputCoordinateScale(session);
    const scaledExtra =
      type === 'mouseWheel'
        ? {
            ...extra,
            ...(typeof extra.deltaX === 'number' ? { deltaX: extra.deltaX * scale } : {}),
            ...(typeof extra.deltaY === 'number' ? { deltaY: extra.deltaY * scale } : {}),
          }
        : extra;
    await session.transport.send(
      'Input.dispatchMouseEvent',
      { type, ...point, ...scaledExtra },
      undefined,
      {
        ...(session.commandSignal ? { signal: session.commandSignal } : {}),
        ...(session.commandTimeoutMs ? { timeoutMs: session.commandTimeoutMs } : {}),
      },
    );
  }

  /**
   * Press `key` under `modifiers`. The key may name its own modifiers like a
   * program's press ("Control+a"): a single-step press_key sent it whole, so
   * the page got a key named "Control+a" and nothing happened (eval 355.413).
   */
  protected async dispatchKey(
    session: SessionState,
    key: string,
    modifiers: string[],
  ): Promise<void> {
    const parts = splitKeyCombo(key);
    let modifierMask = 0;
    for (const name of [...modifiers, ...parts.slice(0, -1)]) {
      const bit = modifierBit(platformModifier(name));
      if (bit === 0) {
        throw new Error(
          formatBrowserErrorTriple({
            code: 'INVALID_KEY',
            reason: `"${name}" in "${key}" is not a modifier.`,
            next: 'Put Alt, Control, Meta, Shift or ControlOrMeta before the key, for example "Control+a"; to enter text use type or fill.',
          }),
        );
      }
      modifierMask |= bit;
    }
    const events = browserKeyPressEvents(parts[parts.length - 1] ?? key, modifierMask);
    await cdp(session, 'Input.dispatchKeyEvent', events.keyDown);
    await cdp(session, 'Input.dispatchKeyEvent', events.keyUp);
  }

  protected async readBox(session: SessionState, backendNodeId: number): Promise<Rect> {
    const result = await cdp<{
      model?: { border?: number[]; content?: number[]; width?: number; height?: number };
    }>(session, 'DOM.getBoxModel', { backendNodeId });
    const quad = result.model?.border ?? result.model?.content;
    if (!quad || quad.length < 8) throw new Error('Element box unavailable');
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    if ([...xs, ...ys].some((value) => typeof value !== 'number')) {
      throw new Error('Element box has invalid coordinates');
    }
    const numericXs = xs as number[];
    const numericYs = ys as number[];
    const x = Math.min(...numericXs);
    const y = Math.min(...numericYs);
    return {
      x,
      y,
      width: Math.max(...numericXs) - x,
      height: Math.max(...numericYs) - y,
    };
  }

  protected async readPageSummary(session: SessionState): Promise<PageSummary> {
    return session.transport.evaluate<PageSummary>(
      `(() => {
      const root = document.scrollingElement || document.documentElement;
      return {
        url: location.href,
        title: document.title,
        viewport: { width: innerWidth, height: innerHeight },
        scrollPosition: { x: root?.scrollLeft || 0, y: root?.scrollTop || 0 },
        pageHeight: Math.max(root?.scrollHeight || 0, document.body?.scrollHeight || 0),
        pageWidth: Math.max(root?.scrollWidth || 0, document.body?.scrollWidth || 0),
      };
    })()`,
      {
        ...(session.commandSignal ? { signal: session.commandSignal } : {}),
        ...(session.commandTimeoutMs ? { timeoutMs: session.commandTimeoutMs } : {}),
      },
    );
  }

  protected async readFocusedText(session: SessionState, virtualEditor = false): Promise<string> {
    return evaluate<string>(
      session,
      `(() => {
      const element = document.activeElement;
      if (!element) return '';
      if (${virtualEditor ? 'true' : 'false'}) {
        const editor = element.closest('.dcg-mq-editable-field');
        if (editor) return String(editor.textContent || editor.innerText || '').trim();
      }
      if ('value' in element) return String(element.value || '');
      return String(element.textContent || '').trim();
    })()`,
    );
  }

  protected invalidate(session: SessionState): void {
    session.generation += 1;
    session.frameEpochs?.clear();
    session.elementMap.clearOpaqueRefs();
    clearBrowserSnapshots(session);
    session.keyboardContinuationTarget = undefined;
  }

  protected invalidateObservation(session: SessionState): void {
    invalidateBrowserObservations(session);
  }
}

export function resolveViewportPosition(
  input: Record<string, unknown>,
  viewport: { width: number; height: number },
): { x: number; y: number } {
  const absolute = readPoint(input.position);
  const normalized = readPoint(input.normalized_position);
  if (!absolute && !normalized) {
    throw new Error('Browser target requires ref, selector, position, or normalized_position');
  }
  let position: { x: number; y: number };
  if (absolute) {
    position = absolute;
  } else {
    if (!normalized) throw new Error('Browser target requires valid coordinates');
    position = {
      x: Math.round(normalized.x * viewport.width),
      y: Math.round(normalized.y * viewport.height),
    };
  }
  if (
    position.x < 0 ||
    position.y < 0 ||
    position.x >= viewport.width ||
    position.y >= viewport.height
  ) {
    // Eval 777827: 8 clicks at y=757..833 / x=1306 right after a 1280x757
    // screenshot; the bare message gave no bound, so retries stayed outside.
    throw new Error(
      `POSITION_OUT_OF_VIEWPORT: position (${position.x}, ${position.y}) is outside the current viewport (${viewport.width}x${viewport.height}; valid x 0-${viewport.width - 1}, y 0-${viewport.height - 1}); scroll the target into view and take a fresh screenshot, or target it by ref or selector`,
    );
  }
  return position;
}

function readPoint(value: unknown): { x: number; y: number } | undefined {
  if (!isRecord(value)) return undefined;
  const x = typeof value.x === 'number' && Number.isFinite(value.x) ? value.x : undefined;
  const y = typeof value.y === 'number' && Number.isFinite(value.y) ? value.y : undefined;
  return x === undefined || y === undefined ? undefined : { x, y };
}
