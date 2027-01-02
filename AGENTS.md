# Rules for coding agents

Every coding agent reads this file. `CLAUDE.md` only imports it.

AIDEA (formerly the Agent Review Board) turns an idea into one prompt a coding agent can execute, by way of a board of expert reviewers. It ships two ways: an Agent Skill (also a Claude Code plugin) that uses the coding agent's own model, and a CLI that uses the person's own Anthropic key.

## Commands

The repository root has no `package.json`: run everything in `packages/aidea-board`. Development needs Node 22.18 or newer; the built scripts run on Node 20+.

```bash
npm install            # also builds dist/ and the skill's script
npm run check          # what CI runs: board checks, typecheck, tests, "the committed skill script is current"
npm run check:board    # the five offline board scripts alone; needs no install
npm run build          # after any change to src/; commit skills/aidea/scripts/aidea.mjs with it
AIDEA_BOARD_PROVIDER=mock node dist/aidea-board.mjs run "an idea"   # the whole flow, canned answers
```

None of these calls a model or needs a key. A paid end-to-end run is the CLI with a real key.

## Where a change goes

- What the board does (reviewers, selection, tiers, prompts, parsing, model table): `packages/aidea-board/src/board/`, which has its own AGENTS.md. The rest of `src/` imports it only through `src/core/board.ts` and `src/core/board-limits.ts` and never copies it.
- `skills/aidea/scripts/aidea.mjs` is built. Never edit it by hand.
- Everything in `skills/aidea/` is installed on users' machines with the plugin. Keep development notes out of it.
- The JSON the harness commands print, the flags and the exit codes are what `skills/aidea/SKILL.md` tells agents to rely on, and no test compares them. Change them together with SKILL.md, the help texts in `src/cli/main.ts` and `src/cli/bin-skill.ts`, and both READMEs.
- A built-in reviewer: follow `design/adding-a-reviewer.md`. The other files in `design/` say in their Status line what is built.
- A session in this repository loads the published skill from `main`, not your working tree. To try a change, run the built script by its path; for a change to SKILL.md, read the working-tree file and follow it instead of invoking the skill.

## Rules that must hold

The comments in the files named here explain them, and most have tests.

- **Keys.** Never write, print or log a key. Output goes through `out()`, `err()` or `printJson()` (`src/cli/util.ts`), and run files through `RunStore`, because those mask it. Read the header of `src/core/redact.ts` before touching a pattern: masking too little has leaked keys, and masking too much has broken every printed path. `shield()` takes only paths the person's own machine supplies, never text from an idea, a model or a run folder.
- **Only the user config** sets the provider, models, base URL or key lookup. Nothing in a project folder can.
- **A run folder is untrusted input.** Read and write it only through `RunStore`, which refuses links. Rebuild what you read field by field, and print its text as one short line (`oneLine()`). A value in it may make the tool refuse, never enable something or lower a check. Skipping the safety screen is the person's own `--no-enhance` on this command, and a printed command carries that flag only when the command that printed it was given it. A finished step is re-read from its raw answer when that answer is still there; a planted safety-screen result with no answer behind it is not used. A project's reviewers load only from the command's `--project-agents` or the user config, and a printed command carries that flag only when the command that printed it loaded them.
- **The skill's script** makes no network call and reads no key or config file. `build-guard.mjs` fails the build on the files, modules and names it lists. It is a tripwire, not a sandbox: a plain `process.env.ANTHROPIC_API_KEY` or a file read passes it, so check those yourself. Never loosen it to make a change pass; add a Node module to its allowlist only on purpose.
- **The safety screen** is skipped only by the person's own `--no-enhance`. No tier turns it off, and `continue` has no `--no-enhance` because a model wrote part of its idea. The screen reads the person's full text, never the summary. It also reads the person's answers to the follow-up questions before any other step reads them, and the stricter of the two results counts. A screen that was refused, failed, cut off or repaired counts as `caution` at least, never `clean`. The Scope Cutter gets the person's original words only when the screen was clean or never ran. The question writer reads the person's original words too: it is asked only after the screen's block check, and when the screen did not pass the text as clean it is told what the screen flagged.
- **Nothing is faked.** A call that failed for a reason that may pass leaves no result, so `resume` or `retry` redoes it, and the brief is never written from a partial board. Any placeholder is named in the warnings.
- **The person chooses** the tier, the ending (`--outcome`), whether there is another round and on which direction. The tool may mention an option (in `board` output, the warnings or `continue_usage`), in fixed words and names from this build, never with text from the request, never in `prompt.md` and never with a `--direction` filled in.
- **The old name keeps working.** The product was `agent-review` until December 2026. The skill, plugin and marketplace are `aidea`; the CLI, package, folders and variables are `aidea-board` / `AIDEA_BOARD_*`, because `aidea` on npm is another tool that owns that command, `AIDEA_HOME` and `~/.aidea`. `src/storage/paths.ts` falls back to the old folders and variables, and `renames` in `.claude-plugin/marketplace.json` moves old plugin installs: never remove an entry from either.
- **The old addresses keep working** only through GitHub's redirects. The repository was `papamills86-moon/agent-review`, then `Beige-Box-Software/A.I.D.E.A.`, then `Beige-Box-Software/AIDEA`, and is now `Beige-Box-Software/A.Idea`. A new repository or fork under an old address would end its redirect and cut off the installs that use it. The product name was written with dots until 2026-12-30; `eval/` keeps that spelling because it records what was run.
- **Token tracking** is never optional and never removed. Every API call is recorded, also one that failed or was cancelled after the stream started: in a run it goes to `usage.jsonl` (marked `partial`). `agents generate` has no run and only prints its tokens; a failed call there prints none yet, which is a gap to fix, not a pattern to copy.

## Merging a pull request

Two review bots read pull requests here: Cursor Bugbot and Graphify. GitHub requires only the two CI checks, and it merges a few seconds after they pass, which is minutes before either bot has commented. Nothing in GitHub makes a merge wait for the bots, so you wait:

- Turn on auto-merge, or merge, only after both bots have reported on the newest commit and every review thread is answered and resolved. A bot has reported when its check run on that commit is completed. Graphify's comments arrive a few seconds after its check.
- After a later push, ask for the reviews again. Bugbot does not run again by itself: comment `bugbot run` on the pull request. Graphify reviews a later push once pushes have stopped for 30 minutes, and its comment on the pull request says how to start it sooner.
- A pull request that a bot does not pick up is not held for that bot. If a bot has started no check run ten minutes after the pull request opened, such as on one of Dependabot's if the bots skip those, go on without it.
- When every check has passed and no thread is open, GitHub refuses auto-merge because nothing is left to wait for. Merge by squash instead.

## Workflow plugins

- A workflow plugin such as Superpowers says how to work. This file wins where the two disagree, and a skill's request for approval adds no stop for work that can be undone.
- **Matt Pocock's engineering skills, where they are installed:** when the maintainer types one of their commands, follow that skill. When you choose, Superpowers wins for a job that both do: its brainstorming, test-driven development, debugging and code review come before `grilling`, `tdd`, `diagnosing-bugs` and `code-review`. Use the rest, such as `domain-modeling`, `codebase-design` and `prototype`, for what Superpowers lacks. `implement` commits to the branch you are on, so make a branch first. A pull request template, where this repository has one, wins over the `pr` skill.
- Fit the process to the job: a change you can show whole in one message needs no design doc or plan.
- Keep chat replies short, and write code, comments, commits, pull requests, docs and warnings in full, plain sentences, also when a plugin such as Caveman asks for less.
- Make the smallest change that fully does the job, the way Ponytail asks, but never cut validation, error handling, security, accessibility or tests.
- A change to how the board looks, moves or is used goes through the design skills you have, such as Impeccable and UI/UX Pro Max together. Pick the command yourself, name it in the pull request, and keep the board's own colours, type and components. Agree on a new or replacement look with the maintainer before you build it. Don't share usage data.
- A skill's design docs, plans, `design-system/` and `.impeccable/` stay out of git. `docs/` is ignored for the same reason.

## Do not add without discussion

- A hosted service, web app, database, account system or Supabase. The hosted version was removed on purpose.
- A provider other than Anthropic in API mode.
- A test framework beyond `node:test`, or a root `package.json`.

## Agent skills

Settings for the engineering skills, which read these three pages by path. This file wins over all three.

### Issue tracker

Bugs and work items are GitHub issues. Specs and plans are not: issues here are public. See `docs/agents/issue-tracker.md`.

### Triage labels

The five defaults: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

`GLOSSARY.md` holds the terms and `design/` the reasons for decisions. Neither sets a rule. See `docs/agents/domain.md`.
