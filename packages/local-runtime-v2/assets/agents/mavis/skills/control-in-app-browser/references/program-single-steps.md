## Single Steps

Multi-step reads, forms, loops and local web debugging belong in one `run_script` program (Browser
Programs above); the rules below govern single-step Browser calls when you make one.

A single step is one `await tools.browser({ action, input, observe })` call inside `run_code`, for a
sub-goal one action finishes or a call the library lacks. Its result is
`r.data = { action, result }`: check `r.isError`, then read `r.data.result` (an inspect's elements
are at `r.data.result.elements`; `query` with `kind: "editable"` uses `r.data.result.targets`). The
other actions' inputs and rarely needed details (result fields, console and network diagnosis,
element line states, icon controls, scroll results, coordinates) are in
`references/browser-details.md`, next to this Skill's `Location` (drop the `files://` prefix to get
the path); read it only when a task needs one of them.

Inputs, flat in `input`; `observe` goes beside `input`, never inside it:

- `navigate`, `open_tab`: `{ url }` (absolute HTTP(S)). `inspect`, `list_tabs`: `{}`. `select_tab`,
  `close_tab`: `{ tabId }`.
- `click`, `hover`, `check` and the other element actions: `{ ref }`; an element action takes
  exactly one of `ref`, `selector`, `position` or `normalized_position`, preferably the latest ref.
  `fill`, `type`: `{ ref, text }` (`fill` clears first).
- The calls the library lacks: `scroll`: `{ ref, direction, distance }`. `drag`, the only one that
  nests: `{ source: { ref }, target: { ref } }`. `paste`: `{ ref, text }` (plain text, never the
  host clipboard). `upload_files`: `{ ref, paths }`.

`inspect` and semantic `query` list `elements` as lines `<ref> <role> <name> [state]`. Copy a ref
whole, only from a result this session returned; `page.ref(ref)` makes it a locator. A result with
`truncated: true` continues with its `continuation` unchanged (`OFFSET_OUT_OF_RANGE`: the content
changed, read again without `offset`). A selector miss returns `candidates`: use one instead of
guessing. A missing form value is not an empty field; password fields never return a value.

### Results, Evidence And Recovery

- One Browser call at a time, never parallel; no `todowrite` list only to mirror Browser progress.
- `observe` (`{ kind: "inspect" }`, or `{ kind: "text", selector, waitForText }`) returns the page
  after a page-changing action as `result.observation`: evidence, not a verified effect. A `click`
  only dispatched the input: see the expected state before claiming it worked. A link expected to
  load another page uses `click_and_wait_for_navigation { ref, timeout }`.
- Check `r.isError` after every call. After a write fails or a call times out, the host refuses the
  rest of that `run_code`'s Browser calls (`BROWSER_PTC_STOPPED`); a failed read does not. A commit
  (submit, send, save, pay, delete, share) is the last Browser call of its `run_code`, after reading
  back what it commits, with `observe`. `safety.requiredNextTool` means returning from `run_code`
  and making that call directly.
- A commit that times out, resets or ends unclearly (`uncertainWrite`) may already have taken
  effect: read the page or the list it changes, never repeat it to find out.
- A navigation, click, scroll, drag or upload may attach one post-action visual: look at it before
  another read. It never changes `success`, authorizes an action or verifies an effect. Use
  `screenshot` when layout matters, not instead of reading the page.
- Once a result holds the requested fact, stop reading. If an action fails or changes nothing, read
  the page once to refresh the target, then do not repeat the same action; explain the blocker or
  ask the user, and never guess coordinates for a stale ref. `scroll` with `moved: false` at
  `atStart` or `atEnd` is a successful no-op.
- Choose a form option only when its meaning matches the user's stated intent. When none matches,
  stop and ask the user, naming the visible choices; do not pick the closest, look again, or search
  files and other tools to reinterpret the page. Skipping unknown fields never authorizes a wrong
  answer.

### Upload Authorized Files

Upload only a file the user attached in the current turn (the exact `path` from the attachment
reminder) or a regular file inside the active workspace; never guess, alter or substitute a path,
and pass it without a `target` wrapper. Check the preview in the post-action visual. On timeout, an
unavailable capability or an unauthorized file, follow the returned recovery; never fall back to
shell, standalone Playwright, AppleScript or Computer Use.
