/**
 * Page-side source of `(element) => boolean`: whether the element is a field
 * fill/type/paste write text into, i.e. a textarea, an input of a text-like
 * type, a contenteditable element, or an ARIA textbox/searchbox. The write
 * path's read-back (cdp-helper), the unfocused-input diagnosis and the ref
 * rebind splice it into their page functions, so they agree on which element
 * is a field.
 */
export const EDITABLE_FIELD_SOURCE = String.raw`(element) => {
  if (!element || element.nodeType !== 1) return false;
  const tag = String(element.localName || '').toLowerCase();
  if (tag === 'textarea') return true;
  if (
    tag === 'input' &&
    !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
      .includes(String(element.type || '').toLowerCase())
  ) {
    return true;
  }
  if (element.isContentEditable === true) return true;
  const role = String((element.getAttribute && element.getAttribute('role')) || '').toLowerCase();
  return role === 'textbox' || role === 'searchbox';
}`;

/**
 * Page-side source of `(element) => { editor, text } | null`: the code editor
 * (Monaco, CodeMirror 6 or 5) whose input the element is or sits in, and its
 * whole document. Null for any other element. Their input element holds no
 * document: Monaco's hidden textarea keeps a few lines around the cursor and
 * CodeMirror renders only the lines in view, so fill reads the editor's own
 * model, and selects all with the editor's own key, not the element's
 * selection. `text` is null when the page keeps the editor out of reach
 * (Monaco bundled without its `monaco` global, as in GitLab).
 */
/**
 * Page-side source of `(element) => Element | null`: the focusable body input
 * node of the Monaco or CodeMirror editor holding `element` (when `element` is
 * that input itself or an outer editor body container such as `.monaco-editor`,
 * `.view-lines`, `.cm-editor`, `.cm-scroller`, or `.CodeMirror`), or `null` for
 * standalone controls inside an editor (e.g. Find/Replace inputs or dialogs).
 */
export const CODE_EDITOR_INPUT_SOURCE = String.raw`(element) => {
  if (!element || element.nodeType !== 1 || typeof element.closest !== 'function') return null;
  const tag = String(element.localName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'button') return null;
  if (
    element.closest(
      '.find-widget, .rename-box, .suggest-widget, .monaco-inputbox, .cm-panels, .cm-search, .CodeMirror-dialog',
    )
  ) {
    return null;
  }
  const cm6Content = element.closest('.cm-content');
  if (cm6Content) return cm6Content;
  if (element.isContentEditable === true) return null;
  const cm6Root = element.closest('.cm-editor');
  if (cm6Root) {
    return element === cm6Root || element.closest('.cm-scroller')
      ? cm6Root.querySelector('.cm-content')
      : null;
  }
  const cm5 = element.closest('.CodeMirror');
  if (cm5) {
    const mainTa = cm5.querySelector(':scope > div > textarea') || cm5.querySelector('textarea');
    if (tag === 'textarea') return element === mainTa ? mainTa : null;
    return mainTa;
  }
  const monacoHost = element.closest('.monaco-editor');
  if (monacoHost) {
    const mainTa =
      monacoHost.querySelector('textarea.inputarea') || monacoHost.querySelector('textarea');
    if (tag === 'textarea') return element === mainTa ? mainTa : null;
    return mainTa;
  }
  return null;
}`;

export const CODE_EDITOR_SOURCE = String.raw`(element) => {
  const editorInput = (${CODE_EDITOR_INPUT_SOURCE})(element);
  if (!editorInput) return null;
  const cm6 = editorInput.closest('.cm-content');
  if (cm6) {
    // The view behind the content element: cmTile from @codemirror/view 6.39, cmView before.
    const tile = cm6.cmTile || cm6.cmView;
    const view = tile && ((tile.root && tile.root.view) || (tile.rootView && tile.rootView.view));
    const doc = view && view.state && view.state.doc;
    return { editor: 'codemirror', text: doc ? String(doc.toString()) : null };
  }
  const cm5 = editorInput.closest('.CodeMirror');
  if (cm5) {
    const instance = cm5.CodeMirror;
    return {
      editor: 'codemirror',
      text: instance && typeof instance.getValue === 'function' ? String(instance.getValue('\n')) : null,
    };
  }
  const host = editorInput.closest('.monaco-editor');
  if (!host) return null;
  const api = editorInput.ownerDocument.defaultView && editorInput.ownerDocument.defaultView.monaco;
  const editors = api && api.editor && typeof api.editor.getEditors === 'function' ? api.editor.getEditors() : [];
  for (const editor of editors) {
    const node = editor.getDomNode && editor.getDomNode();
    const model = node && (node.contains(host) || host.contains(node)) && editor.getModel();
    // 1: EndOfLinePreference.LF, so a CRLF document compares with the text it was given.
    if (model) return { editor: 'monaco', text: String(model.getValue(1)) };
  }
  return { editor: 'monaco', text: null };
}`;

/**
 * Page-side source of `(element, text) => boolean`: paste `text` into the code
 * editor holding `element` at its focused input, true when the editor took it.
 * Inserted text reaches a code editor as typing, and Monaco indents each new
 * line like the one before (a line "Everyone" after "  Version 3" came out as
 * "  Everyone"); a paste keeps the text as it is. Monaco and CodeMirror read
 * the event's own clipboard data and cancel it; false (the caller inserts the
 * text) for any other element or an editor that left the event alone.
 */
export const CODE_EDITOR_PASTE_SOURCE = String.raw`(element, text) => {
  const editorInput = (${CODE_EDITOR_INPUT_SOURCE})(element);
  if (!editorInput || !(${CODE_EDITOR_SOURCE})(editorInput)) return false;
  const doc = editorInput.ownerDocument;
  const view = doc.defaultView;
  let active = doc.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  const data = new view.DataTransfer();
  data.setData('text/plain', String(text));
  const event = new view.ClipboardEvent('paste', {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  const target = active && editorInput.contains(active) ? active : editorInput;
  if (!doc.hasFocus()) {
    const woken = view.__mavisGuestFocusWoken || (view.__mavisGuestFocusWoken = new WeakSet());
    if (!woken.has(target)) {
      woken.add(target);
      target.addEventListener('blur', () => woken.delete(target), { once: true });
      target.dispatchEvent(new view.FocusEvent('focus', { bubbles: false }));
      target.dispatchEvent(new view.FocusEvent('focusin', { bubbles: true, composed: true }));
    }
  }
  target.dispatchEvent(event);
  return event.defaultPrevented;
}`;
