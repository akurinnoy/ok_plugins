---
name: ok-council
description: "Run any question, architecture decision, or trade-off through a cross-model AI Council over EnMaaS (Claude, GPT, Gemini, and RITS open-weights) with parallel first opinions, blind peer review, and a rotating Chairman verdict. Trigger on '/ok-council', 'council this', 'run the council', 'war room this', 'pressure-test this', 'stress-test this', 'debate this', 'порадься з радою', preset flags '--hosted', '--balanced', '--frontier', or high-stakes decisions with real trade-offs between options."
---

# `ok-council` — Cross-Model AI Council

Run a question or decision through genuinely diverse LLM families over EnMaaS in three phases:
1. **Phase 1 — First Opinions:** All preset models answer independently in parallel.
2. **Phase 2 — Blind Peer Review:** Responses are deterministically shuffled (`Response A..N`) and reviewed blindly with structured `accuracy` & `insight` scores (self-scores excluded).
3. **Phase 3 — Rotating Chairman Verdict:** The scheduled (or pinned) Chairman synthesizes agreements, genuine clashes, blind spots caught, a clear recommendation, and the concrete first next step.

## When NOT to Use

- Simple yes/no questions or factual lookups with one obvious answer.
- Trivial style choices without meaningful trade-offs.

## Step 1: Locate `<plugin-root>`

Resolve `<plugin-root>` as **two directories up** from this `SKILL.md` file:
- This file is `<plugin-root>/skills/ok-council/SKILL.md`
- The CLI entrypoint is `<plugin-root>/scripts/council.mjs` (relative to this skill directory: `../../scripts/council.mjs`)

Always invoke `node "<plugin-root>/scripts/council.mjs"` explicitly — never rely on executable (`+x`) file permissions.

## Step 2: Select the Preset

Choose `--preset <name>` based on user flags or decision stakes:

| Trigger / Stakes | Preset | Models |
|---|---|---|
| Default (when unspecified or `--hosted`), "hosted only", or open-weights only | `hosted` | `inkling-2-small`, `muse-spark-open`, `glm-5.3`, `ergo` |
| `--balanced` | `balanced` | `claude-sonnet-5.5`, `gpt-6-luna`, `gemini-4-neon`, `inkling-2-small` |
| `--frontier`, "frontier", or high-stakes / irreversible architecture decisions | `frontier` | `claude-opus-5.5`, `gpt-6.2-astra`, `gemini-4-carbon`, `muse-spark-open` |

Only the built-in presets above exist — there are no user-defined presets. If the user names an unknown preset, `council.mjs run` exits with a descriptive `Unknown preset "<name>". Available presets: ...` error. To see which presets/models are configured, inspect them offline with:

```bash
timeout 30 node "<plugin-root>/scripts/council.mjs" presets
```

Optional per-run flags (pass only if requested by the user):
- `--chairman <name|rotate>` — override Chairman model for this session
- `--no-review` — skip Phase-2 peer review for a faster 2-phase synthesis

## Step 3: Gather Concise Context & Frame a Neutral Prompt

Council models have **no live file or tool access** — they only see the prompt text you pass to `council.mjs`.

1. **If the question depends on local code, configuration, or architecture:** Read **1–3 relevant repository files** first and extract only the essential signatures, snippets, and constraints needed to evaluate the trade-off.
2. **Frame the prompt neutrally:** State the problem, constraints, context snippets, and candidate options objectively without steering the advisors toward a predetermined winner. Match the user's language (e.g., Ukrainian or English) when appropriate.

## Step 4: Execute the Council in a Single Self-Cleaning Background Command

Slow reasoning models (such as `glm-5.3` and `muse-spark-open`) stream tokens over several minutes across three sequential phases, which can exceed default 2-minute or 10-minute foreground tool timeouts. Because shell variables do not persist across separate tool calls, first pick a progress-file path with a foreground `mktemp "${TMPDIR:-/tmp}/ok-council-progress.XXXXXX"` call and keep its output as `<progress-path>`. Then create the `mktemp` query file, register an `EXIT` cleanup trap, write the quoted heredoc, and run `council.mjs` **inside one single background invocation**, passing `<progress-path>` literally (variables do not survive into the later poll calls):

```bash
TMP_QUERY="$(mktemp "${TMPDIR:-/tmp}/ok-council-query.XXXXXX")" && trap 'rm -f "$TMP_QUERY"' EXIT
cat <<'EOF' > "$TMP_QUERY"
<neutral, self-contained framed question + concise repo context>
EOF
timeout 1200 node "<plugin-root>/scripts/council.mjs" run --preset <preset> --query-file "$TMP_QUERY" --progress-file "<progress-path>"
```

**Harness-specific execution rule (mandatory):**
- **All harnesses — narrate while it runs:** after launching the background invocation, poll roughly every 60 s and relay progress to the user.
  - **Claude Code (`Bash` tool):** Set `run_in_background: true`, then call `BashOutput` on that background task every ~60 s.
  - **OpenCode v2 (`shell` tool):** Set `background: true` (and `timeout: 1200000`), then run a foreground `tail -n +<offset> "<progress-path>"` every ~60 s, advancing `<offset>` past the lines already relayed.
  - **Codex CLI (`shell` / `exec_command`):** Save the Step 4 block to a temp script (`mktemp`), then launch that script detached in the background — `nohup bash -c 'bash "<script>"; echo $? >"<exit-file>"' >"<stdout-out>" 2>"<stderr-out>" & echo $!` — and remember the printed PID. The script keeps its own `EXIT` trap, so `"$TMP_QUERY"` is deleted only after the council exits. Then run a foreground `tail -n +<offset> "<progress-path>"` every ~60 s, starting `<offset>` at 1 and advancing it past the lines already relayed, and detect completion with `kill -0 <pid>`: when it fails, read `<exit-file>` for the council's exit status and `<stdout-out>` for the verdict, continue with Step 5, and on a non-zero status read `<stderr-out>` for the error details.
- Post **at most one short status line per poll**, and only for events that are new since the previous poll (e.g. `Phase 1/3: 2/3 models done`); stay silent when nothing new arrived. Stop polling at the completion notification, then emit the final phase summary and present the verdict as described in Step 5.

If the command exits with code `2` reporting a missing `ENMAAS_API_KEY`, stop and ask the user to export `ENMAAS_API_KEY` in their environment. (The `EXIT` trap automatically deletes `"$TMP_QUERY"` whether `council.mjs` succeeds or fails.)

## Step 5: Present the Verdict

1. Present the Markdown verdict returned on `stdout` directly in your reply (preserving the council metadata header, agreements, clashes, blind spots, recommendation, first next step, and sources).
2. **Never** create HTML report files in the user's project directory. Run logs and raw transcripts are persisted automatically under `${OK_COUNCIL_HOME:-${OK_PLUGINS_HOME:-$HOME/.ok-plugins}/ok-council}/logs/`.
