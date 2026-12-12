# TUI capability coverage

The current capability target is **TUI 0.7.2**; see [version and evidence baseline](open-source-status.md#version-and-evidence-baseline) for the separate workspace and embedded-tool versions. “Restored” below describes implementation and assembly, not acceptance of every account or online service.

## Output speed

The activity line and completed-turn summary show provider output tokens divided by
model generation time. Timing starts at the first nonempty text, reasoning, or tool
token and ends when the model finishes, excluding first-token wait and tool execution.
Multiple responses in a turn use total tokens divided by total generation time.

Speed appears after the first response with both provider usage and generation timing;
streaming text is not estimated. Confirmed speed stays visible during later requests
and tools, duplicate messages do not count twice, and a new turn or in-turn context
compaction resets the samples.
Messages without generation timing are excluded. Values below 10 tok/s use one decimal
place; higher values are rounded to integers. Batched provider events measure the
observed generation window, not server hardware throughput.

## Terminal titles and notifications

The interactive TUI also reports [OSC 7501 program status](https://www.superlogical.com/rex/docs/build/program-status)
with `app=mcode`: idle, working, done, error, or blocked on permission, a question,
or login. It reuses the current session's runtime status, including queue handoffs,
compaction and retries, and does not depend on status line items. Cancellation and
suspension report idle; resume reapplies the current status. Completed and failed
results remain reported when the TUI exits. Reports contain only `state`, `kind` and
`app`, and are sent on changes, without a heartbeat or capability query, as
permitted by protocol revision 0.4. Supporting terminals decide how to display
them; other terminals should ignore the sequence. The protocol treats each
multiplexer pane as its own terminal, so MCode does not wrap reports for tmux
passthrough; the multiplexer must implement OSC 7501 for its panes. Redirected
output, headless exec and ACP do not emit these reports. Set
`tui.programStatus: false` to disable them. Existing title and notification
settings remain independent of program status.

Terminal titles show the current state, session name and MCode, for example
`Needs approval | Fix login | MCode`, or `Needs login` while sign-in is required. Renaming or switching a session updates the
title. Unnamed sessions use the project name and a short session ID. Titles are
cleared when MCode exits or suspends and reapplied when it resumes.

Configure these presentation settings in the MCode data directory's `config.yaml`:

```yaml
tui:
  terminalTitle: [status, session-name, app-name]
  programStatus: true
  notifications:
    when: unfocused
    method: auto
    events: [turn-complete, turn-failed, permission-required, question-required]
```

Title items can be ordered or omitted; `project-name` is also available. Set
`terminalTitle` to `null` or `[]` to disable title updates. Unknown items are ignored.
Notification `when` accepts `unfocused`, `always` or `never`; `method` accepts
`auto`, `osc9`, `osc777` or `bel`. Omitting `events` enables all four events; `[]`
disables them. Apply configuration changes by restarting MCode.

Notifications identify the session and suppress duplicates. Completion waits for
the session's queue to finish; failed turns and requests for input can notify
independently. Known foreground focus suppresses notifications by default. When
focus is unknown, delivery is best-effort; cmux manages its own surface focus.
Automatic delivery uses the detected terminal's notification protocol or falls
back to a bell. The existing Windows toast bridge is restricted to local Windows
or WSL interop. Terminal settings and OS notification permissions still apply.

VS Code normally displays a process name in its terminal tabs. To display MCode's
session titles, use this VS Code setting:

```json
"terminal.integrated.tabs.title": "${sequence}"
```

A manually assigned tab title overrides automatic titles. VS Code's bell is a
terminal-tab indicator, not a guarantee of a desktop notification. See the
[VS Code terminal appearance documentation](https://code.visualstudio.com/docs/terminal/appearance#_tab-text).
Inside tmux, OSC notifications require passthrough and support from the outer
terminal; use `method: bel` for a bell fallback.

The evidence column summarizes the historical TUI 0.3.11 restoration record from 2026-09-11. It does not claim fresh TUI 0.6.3 live-service acceptance. Use [current verification status](verification.md#current-source-verification-status) for checks run against the updated source and explicit NOT RUN boundaries.

| Capability | Implementation | Evidence |
| --- | --- | --- |
| MiniMax login, logout, Token Plan, quota, check-in | OAuth Core, account clients, and TUI / CLI entry points restored | Login-state, auth-command, check-in, provider, and ACP tests; production Token Plan session and resume passed |
| BYOK / custom models | Retained; headless model overrides no longer inherit the default Token Plan login requirement | Local protocol server drives runtime, resume, and file tools; live BYOK session passed; managed models still reject unauthenticated requests |
| mcode-tools | Public package's unchanged 0.0.4 artifact, launcher, and short-lived token leases restored | Archive SHA-512, CLI SHA-256, real CLI startup, lease and host integration tests; production shared-broker authentication passed |
| Search and Matrix image / audio / video tools | Matrix MCP and tool assembly restored; search is independent of mcode-tools | MCP configuration and auth-isolation tests; actual search passed; generation requests not run |
| Official and local plugins; runtime GitHub importer | `/plugins` and `mcode plugin` manage official installations and discovered local packages; arbitrary marketplace registration and GitHub URL import are not exposed in the CLI/TUI. See [plugin management](examples.md#4-manage-plugins) | Plugin application, source-page, and offline local CLI tests; actual official catalog read passed |
| Managed connectors | Cloud client, permissions, and invocation adapters restored | Connector runtime and cloud transport tests; actual tool discovery passed; business writes not run |
| Updates | Update entry points and npm/package-manager install-source detection restored; public packages use public npm | Update application and runtime tests; no real installation / upgrade on the development machine |
| Feedback and diagnostic uploads | Reviewed feedback text and minimized diagnostic summaries | Synthetic fixtures exercise session collection and capture/decode the final ZIP upload; no live uploads or real content |
| Automatic LLM error reports | Disabled by default; requires `telemetry.diagnostics` opt-in; bounded diagnostic facts minimized before encryption | Synthetic provider errors and native Headers; final HTTP batches captured and decrypted locally |
| Telemetry | Usage, metrics, and diagnostics each disabled by default with separate opt-ins; `MCODE_DISABLE_TELEMETRY` / `DO_NOT_TRACK` override all channels; usage-event identifiers removed | Privacy regression tests intercept and decode requests locally; no live upload |
| Auto permissions | Cloud classifier restored; local rules and confirmation on failure retained | Classifier client, permission facade, and sandbox tests |
| Model catalog | Online catalog and bundled snapshot fallback restored | Actual build boundary checks and offline startup; online catalog contents not accepted |
| Files, shell, subagents, sessions, headless, ACP | Actual runtime retained | BYOK, file reads, session resume, ACP, sandbox, and status protocol tests |
| Built-in skills, MCP, plugin tools | Original TUI assets and activation conditions retained | Asset build, plugin, and MCP tests; no claim that every skill has passed a real task |

## Model request timeouts

Each model request attempt has a first-response bound: if the provider accepts
the request but sends no response within 300 seconds, the attempt is aborted
and reported as a retryable timeout, so the normal model-request retry runs
instead of waiting for the 20-minute overall request limit. 300 seconds matches
the transport's previous effective wait for response headers. After the first
response event, a stream that stays silent for 300 seconds is failed the same
way; once visible output has started, the turn fails rather than retrying.
Override the bounds in milliseconds with `MCODE_LLM_FIRST_EVENT_TIMEOUT_MS` and
`MCODE_LLM_STREAM_IDLE_TIMEOUT_MS`; `0` disables a bound. Embedding hosts can
also set `firstEventTimeoutMs` and `streamIdleTimeoutMs` per model. The timeout error names
the setting that fired. The 20-minute overall request limit still applies.

## Automatic context compaction trigger

Automatic compaction starts before a model request whose context exceeds the
built-in trigger. That trigger reserves the configured output limit (capped at a
quarter of the window) and then takes 95% of the remainder, so it lands between
about 70% and 95% of the context window depending on the model. Large tool
results and the serialized request size can also start compaction on their own;
tool-result reduction is configured separately under `toolResultCompaction`.

To compact earlier, for example to keep requests smaller, set an upper bound in
the data directory's `config.yaml`:

```yaml
contextManagement:
  compactionTriggerAt: 0.8 # ratio of the context window, or e.g. 300000 tokens
```

A value in `(0, 1]` is a ratio of the current model's context window; an integer
above 1 is an absolute token count. The effective trigger is the lower of this
value and the built-in trigger, so the setting can start compaction earlier but
never later, and has no lower bound: a value below what remains after compaction
compacts before every request. Other values, such as `1.5`, are ignored with a
warning in the runtime log. Automatic compaction cannot be disabled; `/compact`
remains available at any time. Apply changes by restarting MCode.

## Local Bash execution

When the current turn includes native `task_output`, foreground Bash waits up to
60 seconds before returning the same command's background task ID. Its total
command timeout defaults to 600 seconds and is capped at 600 seconds; a shorter
requested timeout applies. Backgrounding and output reads preserve the original
deadline. Without native `task_output`, Bash stays in the foreground with a
120-second default and a 300-second cap, and its schema omits `run_in_background`.
Explicit background commands use the requested timeout; when omitted, the
existing 30-minute runtime watchdog applies.

Only exit code zero is success. Results retain available exit, signal, timeout,
cancellation, and partial-output facts. Large output keeps its original beginning
and end within a 24 KiB first-response text budget, with a full-log reference when
persistence succeeds. `task_output` reads use byte offsets; a successful read can
report a failed command. Stop failures and incomplete logs are reported separately.
An optional `description` supplies the TUI summary while execution and permission
checks continue to use the original command.

## Stopping a conversation and its background work

An explicit user stop (Esc in the TUI) also cancels background Bash commands and
subagents owned by that conversation in the current process, including activated
`task_append` continuations and work spawned by their child turns. Completion
notices for those tasks no longer automatically wake the conversation. Their
terminal results remain unread so the next turn can inspect them through the
background-task reminder and `task_output`.

Leaving a conversation with `/clear` or a session switch still stops its current
turn and pauses its Goal and queued instructions, but leaves background work
running. This pause also applies when unconsumed steering must fall back to the
queue after a history-write failure. A stop rejected because it names an older
turn does not cancel the current turn's background work.

Only locally owned running tasks are canceled; tasks held by another runtime
process are left alone. Child cleanup follows the task's owning child turn, so a
later continuation in the same child session is preserved. Delivery suppression
is held in process memory. If a turn does not release within the abort timeout,
work created later during its shutdown is outside the stop boundary. A delivery
already being admitted can also race with a stop.

Offline regression tests cover cascade ownership, delivery suppression, late
task creation, repeated stops, append completion/shutdown, and queue fallback.
The host integration tests use a scripted runner and real background processes;
they do not establish live-model or cross-platform acceptance.

## Skill directory links

Workspace `.agents/skills`, `.claude/skills`, and `.minimax/skills` support
directory symlinks, both for the entire skill root and for individual skill
directories. Targets may live outside the workspace. Existing external-source
enable settings and duplicate-name priority still apply. Linked directories are
watched for `SKILL.md` creation and edits; broken links are skipped. `SKILL.md`
itself must remain a regular file.

## ACP Skill commands

ACP clients receive enabled Skills alongside built-in slash commands when a session
is created, loaded, resumed, or forked. Discovery uses the session's Agent and
workspace, including installed plugin Skills. Command names come from the runtime
Skill roster (for example, `/review` or `/plugin:review`), not the installation
package name. Select a command and append instructions to invoke it through the
normal Agent turn. `/skills [filter]` lists the session's available Skills.

Built-in command names take priority over conflicting Skill names. Disabled,
duplicate, and invalid command names are omitted. If Skill discovery fails,
built-in commands remain available. Reopen the session after installing or enabling
Skills to refresh its command menu. Protocol tests cover command discovery and
prompt forwarding; this does not establish live Zed or model acceptance.

## Desktop boundary

Background workspace indexing is removed from this distribution. Runtime startup and conversation turns do not collect workspace snapshots, create workspace ZIP archives, or upload/retry them for cloud indexing. The semantic workspace search tool and its enablement policy are also removed; a saved indexing preference cannot reactivate them. Existing indexing records are left inert. User-directed file reading, search, and Git operations remain available.

Desktop features not enabled by default in the original TUI are outside this restoration commitment: remote encrypted prompt updates, cloud session handoff, and native Electron desktop control. Earlier descriptions incorrectly counted removal of those sources as TUI feature loss. Desktop HTTP services and internal generated IDL remain outside the public repository.

Website deployment tools and routes follow the original tool set. Successful deployment still depends on login, service permissions, and backend support; no real deployment has been performed.

## Release boundary

Production client paths are restored without internal registries or test-service addresses as build dependencies. Real account behavior, quota, billing, model quality, media generation, and deployment require separate acceptance. Mocks, protocol fixtures, successful builds, and the source import do not replace that evidence. Public npm `latest` was 0.6.9 on 2026-10-13; that metadata observation does not validate the installed package or deploy a backend. See [verification records](verification.md) and the historical [release audit](release-audit.md) for recorded acceptance results.

## Diagnostic upload privacy

Automatic LLM error reports use an allowlist before buffering and encryption. Schema 3 retains a numeric release version, the fixed metric error category, known error names/codes, HTTP statuses (100–599), and bounded error/cause/properties relationships. It excludes error messages, stacks, headers (including native `Headers`), prompts, request/model metadata, URLs, arbitrary property names/values, and binary data. Unknown event types are dropped; the event type and code location are fixed at the reporter boundary. Encryption remains a transport layer, not redaction. Authenticated transport still uses the signed-in account token and user ID.

The separate TUI incident reporter uses schema 2. It retains a fixed event category, phase/severity/impact, handled flag, generated IDs, timestamps, numeric release/Node versions, known platform/architecture, known error names/codes and HTTP status, and up to 20 fixed breadcrumb names with an optional phase. It excludes free-form error text, stack/cause/aggregate contents, caller context, component/operation labels, terminal/OS strings, and original code locations. Fingerprints are derived only from the minimized category and error facts, so grouping is intentionally coarser. Legacy schema-1 pending and sent files are deleted best-effort at startup and never uploaded; current-schema pending files are projected again before encryption and replaced with their minimized copy before being marked sent. The gateway wire encryption format is unchanged. Production ingestion of schema 2 has not been tested.

Feedback review describes the actual upload: user-reviewed feedback text, bounded client/platform and optional session metadata, and diagnostic **counts**, not original session files. Recognized credentials are redacted from the reviewed description; arbitrary personal text in that description is still sent, so review it before submitting.

Every collected diagnostic artifact, including prioritized session artifacts, is projected through `diagnostic-counts-v1`. The ZIP contains counts of known roles, states, error types/codes, log levels and HTTP statuses, plus parsing/omission indicators. JSON/JSONL can contribute these facts; malformed data, binary attachments and free-text logs contribute no raw content. Source filenames and paths are replaced with opaque archive names; only a small fixed list of artifact kinds (such as `messages.jsonl`) is retained. Unrelated session manifests are not collected. Local source files are unchanged.

There is no raw-attachment upload option in this flow. Prompts, conversation text, tool arguments/results, command output, workspace excerpts, raw errors and unknown fields are excluded even if they contain no recognizable credential pattern. This intentionally reduces diagnostic detail: reproducing an exact response or inspecting an original stack is not possible from these uploads. Future raw attachments would require a separate, explicit review and consent surface describing their contents and scope.

The regression tests use temporary synthetic data and intercepted HTTP only. They decrypt the final automatic-report request as a receiver would, and unzip the actual feedback PUT body after real session-report collection. They do not validate production ingestion of the new schemas, retention policies, live services, other telemetry paths or other platforms.


## Launch-scoped system prompt overrides

The interactive TUI, `exec`, `exec review`, and `mcode acp` can replace or extend the main Agent identity prompt:

```bash
# Replace the identity section; runtime rules, project instructions, Environment, Memory, and Skills stay
mcode --system-prompt-file ./identity.md

# Append text after the identity section
mcode exec --append-system-prompt "List the files you will change first." "Complete this task."
```

Use either `--system-prompt` or `--system-prompt-file`, and either `--append-system-prompt` or
`--append-system-prompt-file`; replace and append can be combined. Each form is one slot, and the
slot written closest to the subcommand wins: `mcode --system-prompt-file a.md exec --system-prompt "..."`
uses the inline text and does not read `a.md`. The flags are also accepted before `exec`, `exec review`,
or `acp`. Other subcommands, such as `login` or `init`, reject them instead of ignoring them.

Files are read once at startup relative to the current directory; a missing, unreadable, or empty file
fails the launch rather than running with an unpatched prompt. A restart after sign-in preserves the
original flags, and the overrides are held in process memory only: they are never written to the
Session or configuration. Task child Agents keep the packaged prompt, so an override affects the
interactive surface it was launched for.


## Ask/Plan answer requests

When the model asks a question through the `ask_user` tool, that turn ends with a durable pending
request instead of a final assistant message. The TUI now recognizes this state from the tool result
and, when a fast reply arrived before the stream drained, from the pending request itself, so the turn
settles as awaiting your answer. Previously the same turn fell through to a retryable
"Runtime completed without a final assistant response" failure even though the question was already
on screen. The settled duration and the `/retry` command follow this state rather than the previous
failed-run path.

## Interactive startup model

Use `mcode -m <provider-id>/<model-id>` or
`mcode "Fix the failing tests" --model <provider-id>/<model-id>` to select the
model for the startup Session. References use the same syntax as `exec --model`,
including `custom_provider:<id>/<model-id>`, model IDs containing `/`, and the
optional `#variant` suffix. The provider must already be configured and the model
must be available to Runtime; invalid references fail before the initial prompt runs.

Without a resume option, this creates a new Session even when no prompt is given.
With `--session <id>` or `--continue`, it updates the opened Session's model before
submitting the prompt. The selection is saved with that Session, so later turns
and resumes keep it. It does not change the global default, and `/new` returns to
the configured default. Omitting `--model` preserves existing startup behavior.
The untargeted `--session` picker cannot be combined with `--model`; provide an ID
or use `--continue` instead. If opening or continuing a Session fails, the override
and initial prompt are not applied.

## Feature panels and chat restoration

In regular mode, independent feature panels occupy the complete visible terminal
area, including short Rewind previews and scope pickers. Closing a panel restores
the current conversation. Closing, replacing or shrinking a transient region
restores the exposed chat rows. This includes inline selectors such as `/theme`,
completion menus, multi-line drafts, image previews, queued messages, task and
Goal summaries, welcome notices and status rows. Short documents refresh in place;
history is reconstructed only when the smaller layout needs to bring scrolled
rows back into view. This rule follows the rendered layout, including asynchronous
updates, rather than requiring each close handler to request a special redraw.
When background running content shrinks entirely within the current screen and
the transient layout stays unchanged, the renderer keeps native scrollback and
the Composer position stable.
Freed rows temporarily remain blank at the top of the active screen and subsequent
output reuses them. This avoids resetting the host's scroll position when a turn
finishes. Redundant resize notifications with unchanged dimensions do not rebuild
history. Viewport-only redraws erase rows in place so terminals that save a cleared
screen to scrollback, including Apple Terminal, do not retain the old Composer,
status line or duplicate transcript rows.

When a change removes or replaces text already in scrollback, the renderer still
reconstructs the current session to avoid stale or duplicate history. Real resizes
and image layout changes also retain the existing reconstruction behavior. A
reconstruction clears earlier shell scrollback and can reset the host's scroll
position; ordinary updates keep native scrolling and selection behavior.

During a run, regular mode lets a row scroll into native history only when later
updates cannot change it. These rows include finished steps, earlier blocks of a
streaming reply, and the welcome banner. The welcome banner omits live account
and runtime status in a conversation; account notices that need action appear
above the Composer. A running tool, a block that is still streaming (such as a
growing table or list), and the last tool step stay on screen until they are
final. If they do not fit, the screen shows their latest rows under a
`↑ N more lines above · still updating` line, and the full rows enter history in
order once final. Long turns extend their visible steps instead of re-folding or
dropping earlier steps, so ordinary progress never needs reconstruction. To keep
long sessions responsive, MCode stops retaining final rows that are far above
the screen; they remain in the terminal's own scrollback. A later reconstruction,
such as after a resize, redraws only the retained recent rows.

Rewind and Fork history-loading hints disappear as soon as their lists are ready.
Returning from a cancelled operation must not leave a stale loading message in the
Composer. Rewind displays its completed result after a successful operation.

## Temporary side conversations

Use `/btw [question]` (or `/side [question]`) to open a temporary side conversation
while the main task continues. The side conversation inherits the latest complete
prefix of persisted history. Completed tool calls retain all their results; an
unfinished group of tool calls is excluded together. The selected boundary is
fixed before creation, so later main-task output does not change that fork.
Inherited tool calls are context and are not executed again.

Press `Ctrl+/` to switch between the main and side views, or `/parent` to return
to the main view. Press `Ctrl+C` on an empty Composer to discard the side
conversation. Side conversations retain the main session's permission mode and
remain hidden from `/sessions` and `/resume`.

When a side-conversation model request fails and can be retried, run `/retry`
in the side view to resend the side conversation's last message without
returning to the main view.
`/doctor` and `/feedback` also work in the side view, so a failed side response
can be diagnosed or reported without leaving it. `/quit` stays unavailable there.

Creation and activation failures record a bounded, redacted cause chain in the
local `session.side.failed` diagnostic event. Feedback uploads still apply the
existing diagnostic-counts projection; raw error text, stacks and session IDs
are not added to the uploaded ZIP. Offline tests cover persisted tool histories,
archives, concurrent parent output, side-session cleanup and local diagnostics;
this does not establish native-terminal or live-model acceptance.

## Programmatic Tool Calling

Programmatic Tool Calling (PTC, beta) lets the Agent write a `run_code` program that
combines `read`, `grep`, `bash` and other tool calls and returns only the filtered
results to the model, which suits bulk file reads and multi-step tasks. It is off by
default and stored as `beta.ptc` in `config.yaml`; turn it on under Preferences in
`/settings`, or enable it for one process with `mcode --ptc` or `mcode exec --ptc`.

PTC applies to new Sessions and to the next compaction of an existing one, never to a
running turn. Whether it applies is decided only by the Session's tool-call mode, set
when the Session is created or after a compaction, so the prompt prefix of a Session
stays stable between turns and subagents follow their own Session mode. Tool
permissions, approvals and cancellation behave as they do for direct calls, read-only
subagents such as Explore still call tools directly, and time spent waiting for an
approval does not count toward the program's own time limit.

In the transcript `run_code` lists its child calls as a group, collapses to call and
failure counts when it finishes, and reopens with `Ctrl+O`. Child calls receive their
full result inside the program, while reading a Session returns tool-call summaries by
default. Denying a child call fails only that call, like a native denial; stopping the
turn stops the whole program.

## Prompt suggestions

When a turn you started finishes and the Composer is empty, it shows a likely next
message as placeholder text; press `Tab` to fill it in. Suggestions are on by default
for users who never chose, and a remote policy can change that default, narrow the
eligible share of Sessions, or stop generation entirely. Your own choice under
Preferences in `/settings`, stored as `promptSuggestion.enabled`, always wins.

Suggestions are generated after a turn settles and are not produced in Plan Mode, Goal
turns, subagent Sessions, `mcode exec`, ACP or the App Server. With BYOK models the
suggestion is not sent to content review.

## Local delete and the trash

Deleting files from a Bash command moves them to the trash by default, on macOS,
Windows and Linux, and keeps the command's own semantics: `-f` survives, a redirect
such as `2>&1` is not treated as a file to delete, and a missing or repeated target no
longer stops the commands that follow `&&`. Directory deletion still requires `-r`,
real failures return a nonzero exit status, and protected paths stay blocked. Inside the
sandbox a name conflict in the trash gets a suffix instead of overwriting, and on macOS
the Finder sound no longer plays for every file.

`permission.nativeDelete` in `config.yaml` opts new Bash calls into the shell's native
delete commands, where deleted files may not be recoverable. Normal permission modes,
sandboxing and the root/home recursive-delete protection remain active. Targets that
cannot be resolved statically, such as shell variables, pipelines or paths outside the
workspace, go through normal permission approval instead of being rejected, while drive
roots, Windows system directories and recursive deletion of home stay rejected in every
mode. `skipWindowsHardSafetyChecks` in `config.yaml` opts a Windows installation out of
the command-text and path checks that can reject valid scripts; it requires a restart and
weakens those checks.

## Request media budget

`requestMedia` in `config.yaml` is read on every use, so changes need no restart.
`requestMedia.image.max_width`, `max_height` and `max_base64_bytes` set the size every
image entering the conversation is encoded to, for tool results and attachments alike,
and it is the only resize applied to Read tool images, attached images and browser
screenshots. `requestMedia.recoveryDivisor` sets how much of the images a rejected
request keeps when it is resent. Invalid values fall back to the defaults field by field.

Each request also stays within an image-count and request-body budget. When a provider
rejects a request for carrying too many images or too many bytes, the turn drops the
older images and resends once instead of failing every later request the same way; the
newest image is always kept. Dropped tool result images are saved to the Session's
`reports/tool-outputs/` folder and replaced with a note giving the path, so `read` can
load them again. Compaction summaries describe images by their saved path instead of
sending them to the summary model.

## Select a plugin for a message

Type `@` in the Composer to search files and installed, enabled plugins. Plugin
candidates show their source so packages with the same display name can be
selected independently. Choose a plugin with Tab or Enter, then describe the task.
The Composer shows `@Name` and retains the plugin identity through editing, undo,
prompt history, queued-message recovery, saved drafts, and `/edit` after a
message is sent. Ctrl+C clearing/restoration and external-editor edits retain
unchanged plugin bindings. If external edits make duplicate labels ambiguous,
reselect those plugins in the Composer. Displayed messages remain readable; Runtime retains
the original input separately when needed to recover the plugin identity for editing.

Selection applies to that message. Runtime checks the plugin's effective Skills,
MCP tools, and App tools again for the turn and asks the Agent to prefer relevant
capabilities. Selecting a plugin does not install or enable it. An unavailable
selection is reported to the Agent rather than redirected to a same-named package.

Exec and ACP text prompts can use the durable linked form, for example
`[@Notes](plugin://notes%40local) summarize these files`. The ID is the package
name plus its `local` or `official` source; display labels do not determine the
selection. Legacy whitespace-delimited `@package-name` text remains supported
when it identifies exactly one effective plugin.
