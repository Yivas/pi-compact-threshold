# pi-compact-threshold

Set when Pi compacts the conversation context: an absolute token budget or a percentage of the model window, per model or per provider. The extension only moves the trigger earlier. It never changes the model context window, and it never delays, cancels, or replaces Pi's own auto-compaction.

Requires Pi with extension support and Node.js 22.6 or later, because the checks run TypeScript through `--experimental-strip-types`.

## Install

From a local checkout:

```bash
pi install ./pi-compact-threshold
```

The package is not published on npm yet. Once it is, the source will be `pi install npm:pi-compact-threshold`.

## Use it

`/compact-threshold` opens a menu in Pi's TUI:

- set a threshold for the model in use;
- pick any model with a search over provider, model id, or display name;
- pick a provider to cover all of its models;
- review, change, or delete stored rules.

`/threshold` is a short alias for the same command, with the same arguments. Use it to avoid the autocomplete clash with Pi's own `/compact`: typing `/comp` lists `/compact` first, and picking that one compacts straight away.

The same command works without the menu, including in print and JSON modes:

```text
/compact-threshold 120k        tokens for the active model
/compact-threshold 1.5m        tokens with a suffix
/compact-threshold 60%         percentage of the model window
/compact-threshold status      resolved rule, native trigger point, usage, guard state
/compact-threshold reset       remove the active model rule
/compact-threshold reset all   remove every rule
```

When a rule applies to the active model, Pi's status line shows the resolved threshold, for example `compact@120k (60%)`.

## Configure

Rules live in one global file, `<agent dir>/compact-threshold.json`, which respects `PI_CODING_AGENT_DIR` and defaults to `~/.pi/agent`:

```json
{
	"version": 1,
	"models": {
		"anthropic/claude-sonnet-4-5": { "mode": "percent", "value": 60 }
	},
	"providers": {
		"openai": { "mode": "tokens", "value": 120000 }
	}
}
```

Model keys use `provider/modelId` and split on the first slash only, so model ids that contain slashes stay addresses. A percentage is greater than 0 and below 100 and is stored rounded to one decimal; a token count is a positive integer. Resolution is strict: model rule, then provider rule, then Pi's native behaviour with no intervention.

## When it acts

The extension checks context usage when a prompt arrives, at `turn_end`, and when a run settles.

- When a run crosses the threshold and has a natural continuation (tool results or queued messages), the extension summarizes older messages with Pi's compaction helpers and returns a compaction draft at `turn_end`. Pi commits the compaction and the next request uses the compacted context. The run keeps going and no response or tool call is cut short.
- When a prompt arrives while Pi is idle and the context is already at or above the threshold, the extension waits for Pi's native compaction before letting the prompt through.
- When a run ends above the threshold with no continuation, the extension asks Pi to compact once the run has settled.

`keepRecentTokens` (default 20000) and `reserveTokens` (default 16384) come from Pi's settings, globally or per model.

Three cases leave Pi entirely in charge:

| Case                                                  | Behaviour                                              |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Threshold at or above the context window              | No intervention                                        |
| Threshold at or above `contextWindow - reserveTokens` | Pi's own check fires first, so the extension stays out |
| `compaction.enabled` is `false` in Pi's settings      | Nothing runs                                           |

Because of the second case, a high percentage such as 95% can be inert on a model whose window is already covered by Pi's own reserve. The menu marks those entries.

## Anti-loop guard

A compaction that leaves the context at or above the threshold would fire again on the next turn. The guard prevents that for native and boundary compactions alike. After a compaction it waits for a fresh usage reading and re-arms only when the context falls below the threshold minus a 10% margin. A rule is paused for the rest of the session, and reported once, when a compaction does not reduce the context below the threshold or when two compactions in a row fail. A failed or cancelled boundary summary leaves the run untouched. Changing the model, changing the threshold, or starting a session re-arms it.

## Limits

- Configuration is global only; there is no per-project file.
- The only file written is the configuration above. Writes are atomic, a corrupt file is preserved as `compact-threshold.json.corrupt-<timestamp>` before being replaced, and a file from a newer version is never overwritten.
- Mid-run compaction returns a compaction draft to Pi. Pi does not emit `compaction_start`, `compaction_end`, or `session_compact` for that draft, so other extensions listening for native compaction events will not see it. The compaction entry is still stored in the session and the next request uses it.
- A mid-run compaction adds one or more summary model requests to Pi's configured provider before the next step (a split turn can make two) and replaces most of the prompt cache.
- No external connections beyond Pi's configured provider, no telemetry, and no subprocesses.
- The menu needs TUI mode; other modes answer with text.

## Development

```bash
npm install
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
npm run pack:check
```

`npm test` runs the suite with `node --test`.

Bug reports, feature proposals, and pull requests are welcome under the [MIT License](LICENSE); see [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [SECURITY.md](SECURITY.md), and [CHANGELOG.md](CHANGELOG.md).
