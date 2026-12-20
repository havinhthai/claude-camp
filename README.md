<div align="center">
  <img src="assets/logo.png" alt="claude-camp" width="140" />

# 🏕️ claude-camp

**A PM-orchestrated development workflow for Claude Code.**

Brief one project manager — it plans, delegates to sub-agents, verifies, and ships. You stop micromanaging the agent.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-Plugin-d97757.svg)](https://code.claude.com)
[![Version](https://img.shields.io/badge/version-1.5.2-3fb950.svg)](#)

> **v1.5.2** — Your edits to camp's block in `~/.codex/AGENTS.md` are kept. Until now, opting in another project, `/basecamp refresh` and the read-barrier commands put camp's text back over them.

> **v1.5.1** — An optional read barrier for Codex. Codex's sandbox limits what it writes, not what it reads, so any session can open another project or a past conversation. If you turn the barrier on, camp denies those reads in every Codex session, plain `codex` included, and `codex status` proves it by trying. It costs internet access for every command Codex runs, so it is off until you say yes. See [Read barrier](#read-barrier), including what it can't cover.

> **v1.5.0** — Continue a camp project in Codex CLI, and come back. When the Claude quota runs out, `/camp:handoff codex` (or one command in a plain terminal) carries the conversation over; PmCamp, the project rules and `CLAUDE.md` load in Codex through one user-level hook. Off by default, opted in per project, and no tracked file in the repo changes. Uncommitted work can no longer close a milestone as `PASS`. caveman is no longer installed; `/basecamp` still warns when it is always on. Claude sessions load exactly the same persona text as v1.4.0. See [Using camp with Codex](#using-camp-with-codex).

> **v1.4.0** — Portability. `/basecamp`'s audits and stamped copies run through one Node script (`scripts/camp.js`), so they work the same in bash, PowerShell and cmd, and stamps ignore line endings, so Windows and macOS teammates see the same state. PmCamp talks to you in your language (projects set up earlier can pin the old Vietnamese with one `Working agreements` line, offered on refresh). Milestone close observes every kind of product, not only web UIs: real HTTP requests for APIs, the built binary for CLIs, a simulator for mobile, a trigger for jobs — one observation per criterion, and it never installs those tools itself. A general fix-up ladder for "the browser can't open localhost", loopback-only dev servers in new scaffolds, a Claude Code version check (≥2.1.257), and CI on Linux, macOS and Windows.

> **v1.3.0** — Two gates for PmCamp, borrowed as ideas from the BMAD method. A **readiness check** before you confirm milestones: every requirement mapped, acceptance criteria present, unknowns spiked, no conflict with ADRs → `READY` or `GAPS`. A **milestone close** that traces each acceptance criterion to evidence and ends in `PASS` / `CONCERNS` / `FAIL` / `WAIVED` — a waiver only in your own words, and a criterion PmCamp couldn't observe stays `CONCERNS` until you check it. Both are files in `.claude/camp/workflows/` that PmCamp reads when they apply: nothing loads them otherwise. PmCamp also labels its claims ✅ confirmed / 🔎 deduced / ❓ hypothesis and answers a mid-milestone requirement change with impact + options. The persona shrinks 8,479 → 7,533 chars (−288 tokens per main-session request); sub-agents are unchanged.

> **v1.2.8** — Cuts what every spawn loads from outside camp's own files: the Artifact tool off, a `general-purpose` override without the Skill tool (no skill listing in sub-agents), one memory system instead of two, ponytail scoped to general-purpose sub-agents, and an opt-in cleanup of superseded camp lines in older `CLAUDE.md` files. Measured per first request: socialcamp sub-agent 50.3–54.2k → 14.2k tokens, main 62.3–65.0k → 31.9k; a fresh FastAPI project's sub-agent 43.3–44.6k → 12.2k.

> **v1.2.7** — PmCamp lives in the main session only: a plugin `SessionStart` hook injects `.claude/PmCamp.persona.md`, so sub-agents stop loading (and impersonating) the PM, and `.claude/PmCamp.md` becomes a 288-char stub. Stack-agnostic rules move to `.claude/rules/core.md`, which reaches every sub-agent. Measured project memory per sub-agent spawn drops 55–70% (e.g. FastAPI 6,315 → 2,456 tokens).

> **v1.2.5** — An on-demand `docs/ARCHITECTURE.md` module map (read before cross-module work) + an always-loaded **Known pitfalls** list (two-strikes, capped at 10) against "fix A, break B"; PmCamp's own ceremony scales with Superpowers' Bounded classification — tests, impact analysis, and verification are never skipped.

> **v1.2.4** — All code is English (identifiers, comments, commits; Vietnamese stays for PmCamp ↔ user only); sub-agents must run **pre-change impact analysis** via code-review-graph before editing shared code, and verify the impacted callers' tests — TDD alone doesn't catch cross-feature regressions.

</div>

---

`claude-camp` turns Claude Code into a small, disciplined engineering team. Instead of steering an agent step by step, you brief a **PM persona — PmCamp**. It triages your requirements, breaks them into milestones, delegates the build to sub-agents, and **never reports work as "done" without verifying it** against tests, git history, and your acceptance criteria.

Two commands run the whole loop:

- **`/basecamp`** — one-time project setup (a new project *or* an existing codebase)
- **`/kickcamp`** — hand it a requirements doc; it delivers the feature

## Table of contents

- [Highlights](#highlights)
- [Installation](#installation)
- [Supported stacks](#supported-stacks)
- [Commands](#commands)
- [How it works](#how-it-works)
- [What `/basecamp` sets up](#what-basecamp-sets-up)
- [The PmCamp persona](#the-pmcamp-persona)
- [Using camp with Codex](#using-camp-with-codex)
- [Optional tools](#optional-tools)
- [Roadmap](#roadmap)
- [Repository structure](#repository-structure)
- [License](#license)

## Highlights

- 🧭 **One point of contact.** You talk to PmCamp — in your own language; code and agent-written docs stay English — and it orchestrates everything, pulling you in only for gaps, plan sign-off, real decisions, and verified completion.
- 🔍 **Verification-first.** No milestone is "done" on a sub-agent's word — PmCamp checks tests, real commits, and acceptance criteria, and closes each milestone with a criterion → evidence table and a verdict (`PASS` / `CONCERNS` / `FAIL` / `WAIVED`). It also **runs the product** and observes each criterion once through its real entry point — a browser for web UIs, HTTP requests for APIs, the built binary for CLIs, a simulator for mobile — so passing tests alone doesn't close a milestone.
- 🌱 **Greenfield *or* brownfield.** `/basecamp` scaffolds new projects and safely **adopts** existing ones (detect stack, map the code, never overwrite) — see [Supported stacks](#supported-stacks).
- 🧱 **Python *and* Node backends.** FastAPI/Django (Python) or NestJS ★/Fastify/Express (Node), with PostgreSQL/MySQL/SQLite **or MongoDB** (Django: SQL via its own ORM). Scaffolds run the official generator, then overlay a module-based structure shipped as bundled rules (Django keeps its own app layout). Dev servers listen on loopback only.
- 🎚️ **Model tiers.** Pick a tier once (Flagship / Premium ★ / Balanced / Economy) — `/basecamp` writes it to `.claude/settings.json`: the PM model plus the default subagent model (`CLAUDE_CODE_SUBAGENT_MODEL`) for every spawn that names none. Measured on Claude Code 2.1.289, a dispatch's own `model` wins — Superpowers picks per role (Haiku mechanical, Sonnet build, Opus final review), which fits Premium and Flagship; on Balanced or Economy an Opus final review exceeds the tier. Built-in Explore and Plan inherit the PM's model unless the dispatch names one, so PmCamp passes one (Explore → Haiku, Plan → Sonnet). Want a hard ceiling instead? Add `"CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"` to the settings `env` (opt-in).
- 🪙 **Token-efficient by design.** Graph-before-grep, scoped reads, sub-agent isolation, session hygiene rules, a snapshot `STATUS.md`, and optional command/output compression.
- 🧩 **Composes, doesn't compete.** Builds on Superpowers (workflow), Karpathy's principles, claude-mem, and code-review-graph instead of re-implementing them.

## Installation

In Claude Code:

```text
/plugin marketplace add havinhthai/claude-camp
/plugin install camp@claude-camp
```

That's it — `/basecamp` and `/kickcamp` are now available in every project. No cloning, symlinking, or file-permission setup.

Update later with:

```text
/plugin marketplace update
```

**Requirements**

- **Claude Code ≥2.1.257** (tested on 2.1.289). `/basecamp` checks the running version: below 2.1.257 the Flagship tier's `fable` alias and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` don't exist; below 2.1.251 `CLAUDE_CODE_SUBAGENT_MODEL` overrides every sub-agent's model.
- **Node.js ≥20 on your PATH.** Claude Code's native installer doesn't include it, and camp's persona hook and `/basecamp`'s audits and copies run on it.
- **git**, on macOS, Linux or Windows. On Windows any shell works: camp's commands are the same in Git Bash, PowerShell and cmd. CI runs the hook and script tests on all three, with Node 20 and 24.

## Supported stacks

| Stack | `/basecamp` (new project) | `/basecamp adopt` | Rule files | Milestone-close observation |
| --- | --- | --- | --- | --- |
| React + Vite, Next.js | scaffolded | ✅ | `core.md` | browser (agent-browser, else Playwright MCP) |
| FastAPI | scaffolded | ✅ | `core.md` + `python.md` (+ `mongodb.md`) | real HTTP requests |
| Django (SQL) | scaffolded | ✅ | `core.md` | HTTP requests / browser |
| NestJS, Fastify, Express | scaffolded | ✅ | `core.md` + `node.md` (+ `mongodb.md`) | real HTTP requests |
| Go, Java, Kotlin, Rust, PHP, C#, Ruby, … | create it with its own tooling, then adopt | ✅ — existing tooling recorded, never replaced | `core.md` (code-review-graph parses these languages) | per surface |
| React Native / Expo | create it with Expo, then adopt | ✅ | `core.md` | Maestro, else mobile-mcp, on a simulator (iOS needs macOS); else your manual check |
| CLIs, libraries, workers | create it, then adopt | ✅ | `core.md` | the built binary / a consumer script / a real trigger |

`mongodb.md` is Mongoose/Beanie-specific, so it's copied only for Node and FastAPI backends. PmCamp never installs a surface tool (Maestro, Java, simulators) itself: it names what's missing, and those criteria wait for your check.

## Commands

| Command | Purpose |
| --- | --- |
| `/basecamp` | Bootstrap a project. Audits and installs the global toolkit, scaffolds to the chosen stack, and writes `CLAUDE.md` + the PmCamp persona. Runs in **greenfield** mode (new) or **adopt** mode (existing codebase). |
| `/basecamp adopt` | Force adopt mode for an existing codebase — detect the stack, build the code graph, scaffold only what's missing, never overwrite. |
| `/basecamp refresh` | Sync project-local copies (`PmCamp.md`, `PmCamp.persona.md`, `rules/`, `camp/workflows/`, the opt-in `agents/general-purpose.md`) with the installed plugin version, migrating pre-1.2.7 projects to the hook-injected persona; user-modified files are never overwritten without confirmation. Then five opt-in steps, each shown as a diff first: spawn-cost settings, memory consolidation, a `CLAUDE.md` cleanup of superseded camp lines, project hygiene (`.claude/** text eol=lf` in `.gitattributes`, `.playwright-mcp/` in `.gitignore`), and Codex support. |
| `/kickcamp <doc>` | Hand a requirements doc to PmCamp: triage → readiness check → milestones (you confirm) → build via sub-agents → **verify** (tests + git + acceptance, plus a real-path observation of each behaviour change) → milestone verdict → report. |
| `/camp:handoff codex` · `/camp:handoff resume` | Switch to Codex, or pick up what Codex left (projects opted into Codex only). In Codex the same steps are the `camp-handoff` skill. |

## How it works

**Setup once** — run `/basecamp` in a project. It prepares the foundation (toolkit, `CLAUDE.md`, PmCamp, `docs/`) and stops before any feature code.

**Then, per feature** — drop a spec in `docs/requirements/` and run `/kickcamp <doc>`:

```text
you → /kickcamp doc
        │
        ▼
   PmCamp: triage ──(gaps?)──► ask you 🟡
        │
        ▼
   readiness check: READY / GAPS 🟡
        │
        ▼
   milestones ──► you confirm
        │
        ▼
   per milestone: Superpowers workflow via sub-agents
        │
        ▼
   PmCamp VERIFY: tests + git log + acceptance
                  (+ observe it: browser / HTTP / CLI / simulator)
        │
        ▼
   milestone close: criterion → evidence table
                    PASS / CONCERNS / FAIL / WAIVED
        │
        ▼
   report with evidence ──► you approve ──► next milestone ↺
```

You only step in at four moments: a requirement gap, milestone sign-off, a real decision or blocker, and a verified-done report. The gates ride those moments — readiness questions come with the milestone plan, the verdict with the done report — so they add no extra round-trips. The gate procedures live in `.claude/camp/workflows/` (`readiness.md`, `milestone-close.md`): PmCamp reads one when its moment comes, so they cost nothing in any other session or sub-agent. Bounded tasks skip readiness and close with one evidence line instead of the table; verification and the real-path observation never skip.

## What `/basecamp` sets up

On first run, `/basecamp` audits and installs (only what's missing) a curated global toolkit — you don't install these by hand:

- **[Superpowers](https://github.com/obra/superpowers-marketplace)** — the brainstorm → plan → TDD → review workflow
- **[andrej-karpathy-skills](https://github.com/forrestchang/andrej-karpathy-skills)** — engineering principles (Simplicity First, Surgical Changes, …)
- **[ponytail](https://github.com/DietrichGebert/ponytail)** — writes the minimum code that works (YAGNI ladder: reuse > stdlib > native > dep > one line > minimum), safety-preserving (never trims validation/security/accessibility) — trims LOC, tokens, and cost
- **[claude-mem](https://github.com/thedotmack/claude-mem)** — cross-session memory (opt-in: `/basecamp` asks first, and skips it if you already use another memory tool)
- **[code-review-graph](https://github.com/tirth8205/code-review-graph)** — an AST map of your code (query it instead of reading the whole repo)
- **[Matt Pocock skills](https://github.com/mattpocock/skills)** — `improve-codebase-architecture`, `git-guardrails-claude-code`, `setup-pre-commit`
- **Optional, token-saving:** [`rtk`](https://github.com/rtk-ai/rtk) (compresses command output) and [`agent-browser`](https://github.com/vercel-labs/agent-browser) (cheap browser for dynamic/auth pages)

If an install is blocked by a permission or classifier prompt, `/basecamp` prints the manual command and continues instead of stalling. Re-runs are idempotent — anything already present is skipped.

### What each spawn costs

Every session and every sub-agent starts by loading tool definitions, the skill listing, memory files and hook output. Most of that comes from outside camp, so `/basecamp` asks about these — the ponytail matcher is set by default — and `/basecamp refresh` offers them to existing projects as a diff first; existing keys are never changed:

| Setting | Saves per spawn (measured) | You lose |
| --- | --- | --- |
| `enableArtifact: false` (`.claude/settings.json`) | ≈11–20k tokens, main + every sub-agent — the tool's definition varies 55–89k chars between sessions | publishing a report as a shareable page; teammates can't re-enable it locally |
| `.claude/agents/general-purpose.md` — the built-in role text, minus the Skill tool | ≈11.8k tokens per sub-agent (the skill listing) | skills inside sub-agents — none of Superpowers' sub-agent prompts use one; the PM hands a sub-agent a skill's `SKILL.md` path instead. Superpowers' opt-in "orchestrator sub-agent" mode needs the file removed |
| `autoMemoryEnabled: false`, after a one-time migration | the `MEMORY.md` index: 7.3k tokens per spawn on socialcamp | auto-memory; standing preferences move to `## Working agreements` in `CLAUDE.md`, history stays in claude-mem — memory files are never deleted |
| `syncClaudeAiSkills: false` (`.claude/settings.local.json`) | ≈3.4k tokens | your claude.ai-synced skills, in this project only |
| mattpocock-skills disabled here + standalone `improve-codebase-architecture` | ≈1k tokens | its other 11 skills (several overlap Superpowers) |
| `env.PONYTAIL_SUBAGENT_MATCHER: "^general-purpose$"` | ≈1.9k tokens per Explore / Plan / other non-general-purpose spawn | nothing: implementers and reviewers are general-purpose and keep ponytail's ladder |

ponytail can be kept out of every sub-agent with a matcher that matches no agent type, e.g. `"^off$"` — implementers then lose the ladder, and only the "Write the least code that works" line in `CLAUDE.md` and `/ponytail-review` at milestone close remain. Never turn off bundled skills or `workflow-authoring` to save tokens: the skill listing refills to its budget cap, and the main session's Workflow tool grows from 9k to 43k chars.

## The PmCamp persona

`PmCamp.persona.md` in this repository is the **single source of truth** for the PM's behaviour, together with its gate procedures in `workflows/`. `/basecamp` copies it into the project's `.claude/PmCamp.persona.md`, version-stamped so drift is detectable, and the plugin's `SessionStart` hook injects it into the **main session only** — at startup, resume, `/clear` and after `/compact`, even when the session starts in a subdirectory. Sub-agents never receive it; they see `.claude/PmCamp.md`, a short stub that root `CLAUDE.md` imports. If hooks are off, the stub tells the main session to Read the persona itself. A persona over 9,500 characters isn't injected — past 10,000 Claude Code would hand the model only a 2k-character preview — so the PM is told to Read the file and to warn you instead.

`/basecamp` finds its files through `${CLAUDE_PLUGIN_ROOT}`, which Claude Code fills in, and runs its audit and stamped copies through `scripts/camp.js` — one command line for every shell. Stamps hash the text with LF line endings, so a Windows checkout and a macOS checkout of the same copy agree (copies stamped by older camp versions still audit as before).

To change how the PM behaves — verification, communication style, state handling — edit `PmCamp.persona.md` (or the gates in `workflows/`) here, commit, and push. Every later `/basecamp` picks up the new version; existing projects sync their copies with `/basecamp refresh` (untouched copies update automatically, user-edited ones only with confirmation). On projects set up before v1.2.7, refresh moves the persona out of `.claude/PmCamp.md` into `PmCamp.persona.md` and writes the stub — if you had edited it, it asks first and keeps your edits byte for byte.

When you correct a standing preference — report format, workflow, a do or don't — PmCamp writes it to `## Working agreements` in the root `CLAUDE.md` the first time (capped at 10 lines) and tells you; agent mistakes go to `## Known pitfalls` instead, on the second occurrence.

PmCamp talks to you in the language you write to it in; a `Working agreements` line such as `- Talk to the user in Vietnamese (2026-10-05)` pins one. Code, commits and agent-written docs stay English either way. Personas before v1.4.0 always answered in Vietnamese, so when `/basecamp refresh` replaces one it offers that pin as a diff first — nothing changes for an existing project unless you choose so.

Verification goes beyond tests: PmCamp builds and runs the product and observes each acceptance criterion once through its real entry point — the primary flows and UI states (empty/loading/error/validation) in a browser against `DESIGN.md`, a real request against the running API and its database, the built CLI from a clean directory, a simulator for mobile, a real trigger for a background job. If the browser can't open a local app that `curl` reaches, it follows a short loopback ladder (`localhost` ↔ `127.0.0.1`, then `[::1]`, then Playwright, then your manual check) without editing your dev-server config. At close it lists every acceptance criterion with its evidence — a test that ran, an observation it made, a commit — and gives one verdict: `PASS`, `CONCERNS` (nothing failed, but a risk remains — including a criterion it couldn't observe itself, which stays open until you confirm its manual checklist), `FAIL`, or `WAIVED` (a criterion left unmet because you said so; your words go into the requirements doc). `STATUS.md` collapses each closed milestone to one `M<n>: <verdict> (date)` line (pruned like the rest of the snapshot), and up to three retro lines go under `## Retro` in the requirements doc — a repeat feeds Known pitfalls.

PmCamp labels claims about status, causes and outside systems: ✅ confirmed (with the evidence), 🔎 deduced, ❓ hypothesis — a guess is never presented as fact. If you change a requirement mid-milestone, it first lays out the impact on this and later milestones, ADRs, `ARCHITECTURE.md` and tests, with 2–3 options, and updates the doc and `STATUS.md` after you decide.

## Using camp with Codex

For when the Claude quota runs out mid-project: continue in [Codex CLI](https://github.com/openai/codex), then come back. Needs Codex CLI ≥0.179.0, installed and logged in by you.

**Read this first.** Codex sends what it reads in the project, and any conversation you hand over, to OpenAI under your own account. Camp never opts a project in by itself, so decide per project, especially for a client's code. Recommended: turn off training in ChatGPT → Settings → Data Controls → Improve the model for everyone. Codex can also read every other folder on your disk; the optional [read barrier](#read-barrier) closes that.

### Turn it on

1. Run `/basecamp refresh` in the project and answer **Yes** to the Codex question. You see a diff of your user-level Codex files, and every file is backed up before it is written. Once per machine it then asks about the [read barrier](#read-barrier); No is the default. No tracked file in the repo changes; `.camp/` goes into this clone's `.git/info/exclude`.
2. Open plain `codex` in the project once and approve the three "camp" hooks when it asks.
3. From then on, start Codex with the camp profile: `codex -p camp`.

What camp adds under `~/.codex` (and one skill in `~/.agents/skills`):

| Added | What it does |
| --- | --- |
| three hook entries + `camp/camp-codex.cjs` | load PmCamp and `.claude/rules/` in opted-in projects; sub-agents get the rules, never the persona. Any other camp project gets one "off for this project" line |
| `camp.config.toml` (the `camp` profile) | model, effort, workspace sandbox, approval on request, local dev servers reachable, internet blocked until you approve a command |
| only if you turn it on: `default_permissions`, `[permissions.camp.filesystem]` and two MCP changes in `config.toml` | the [read barrier](#read-barrier) — in every project |
| `project_doc_fallback_filenames` in `config.toml` | Codex reads `CLAUDE.md` where a folder has no `AGENTS.md` — in every project |
| `rules/camp.rules` | `git add`, commits, pushes, tags, releases, publishes and deploys ask you — in every project |
| a short block in `AGENTS.md` | makes Codex tell you when camp's hook did not run. Edit it if you like: updates leave an edited block alone |
| the `camp-handoff` skill | the switch steps, on the Codex side |

### Switch

| Situation | Do this |
| --- | --- |
| Claude → Codex, planned | `/camp:handoff codex`, then run the command it prints |
| Claude → Codex, quota already gone | in a plain terminal, in the project: `node ~/.codex/camp/camp-codex.cjs resume --from claude`, then run the command it prints |
| Codex → Claude | ask for the `camp-handoff` skill, then `claude "/camp:handoff resume"`; Claude Code makes the brief itself |

A conversation up to about 30k tokens moves over whole. A longer one, every switch on Windows, and every switch back to Claude use a short brief instead: the last exchanges, git state, and pointers to `docs/STATUS.md` and the Superpowers ledger. `--full` moves a long one whole anyway; a 1.2 MB session cost 270k uncached tokens on its first turn. Transcripts are only read, on your machine, and the switch never needs Codex's model to do it: the hook, Claude Code or your terminal writes the brief into the project's `.camp/`, and the model reads that. Both the brief and the conversation Codex imports go through a copy in which text that looks like a secret (API keys, tokens, passwords, private keys) is masked. The output of a command or tool that read a `.env*`, `*.pem`, `*.key`, `*credentials*`, `*secret*`, `.netrc`, `.pgpass`, `.npmrc`, `.kube/config` or `.docker/config.json` file is left out. The masking catches common formats, not every secret, so don't paste secrets into a session you plan to hand over.

Three habits keep the project straight:

- **One tool at a time.** Commit or finish the task before you switch. When you start a session, camp tells you if the other tool was active since.
- **Start milestones in Claude Code.** `/kickcamp` and the readiness check run there; Codex continues what has passed.
- **A verdict from Codex is provisional.** Run the milestone close again in Claude Code before you call it done.

Don't use Codex's own `/import` for this: it selects the last 30 days of **every** project, plus settings, plugins and MCP servers. Camp imports one conversation.

### Check, update, remove

`/basecamp refresh` updates the Codex files along with the project's copies. To run the commands yourself, use `scripts/camp.js` from the installed plugin or from a clone of this repository:

```text
node <claude-camp>/scripts/camp.js codex status              # versions, local edits, hook approvals, last run, the read barrier and its proof
node <claude-camp>/scripts/camp.js codex barrier             # what it does and costs; `on` / `off` to change it (a diff; add --yes to apply)
node <claude-camp>/scripts/camp.js codex confidential        # the list; `add <folder>…` / `remove <folder>…` to change it
node <claude-camp>/scripts/camp.js codex remove --project    # this project only (a diff; add --yes to apply)
node <claude-camp>/scripts/camp.js codex remove              # everything camp added (the read barrier too), and nothing else
```

### Read barrier

**Off unless you turn it on.** Codex normally lets the model read your whole disk: other projects, past conversations, login files. The barrier denies that, in plain `codex` as well as `codex -p camp`, in every project on the machine, camp or not. Know the price first:

- **No command Codex runs gets internet, not even one you approve,** in every project. `git push`, `npm install` and `gh` move to your own terminal. (Codex 0.179.0 keeps its sandbox on approved commands as soon as one read is denied.)
- **Listing a confidential folder also blocks local dev servers in Codex,** because claude-mem's worker would answer questions about every project through a local port. Check a running app in Claude Code instead.
- **MCP servers run outside the barrier.** Camp handles two, as part of the diff you confirm: `code-review-graph` runs inside the sandbox from its installed command (`status` warns when that version changes), and `agentmemory` is turned off in Codex. Any other server stays outside; `status` names it.

`/basecamp` asks once, and so does `codex install` in a terminal. By hand:

```text
node <claude-camp>/scripts/camp.js codex confidential add ~/work/client --yes   # optional, any number of folders
node <claude-camp>/scripts/camp.js codex barrier on                             # a diff; add --yes to apply; `off` puts everything back
```

What it denies:

- **The folders you list as confidential**, with their git worktrees. A worktree you create later, outside the listed folder, needs another `codex install`.
- **Every store that mixes projects:** `~/.claude`, `~/.claude-mem`, Codex's own sessions, history and databases, shell history, and the same for Cursor, Gemini, Copilot and the desktop apps.
- **Logins:** `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.gnupg`, `~/.docker`, `~/.kube`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`. If you sign commits, the key folder stays readable and camp says so: SSH signing then works, GPG signing doesn't (the sandbox blocks `gpg-agent`), so sign those in your terminal. Yarn 1 stops when `~/.npmrc` exists and can't be read; npm and pnpm don't mind.

Codex keeps reading its skills, plugins and the rest of the disk. Approved commits work, and an approved command still can't read a denied folder. `codex status` runs a small program inside Codex's real sandbox that tries every denied place and claude-mem's port, with and without the profile, and prints what got through. Run it after each Codex update: the barrier was measured on 0.179.0 on macOS, and a setting a newer version no longer knows can fail open.

What it can't cover:

- **Confidential files outside the listed folders,** such as a client's PDF in Downloads or a copy in another project. List that folder too, or keep such files inside the project.
- **`-s` / `--sandbox` on the command line, or `sandbox_mode` in a profile.** Either one switches the barrier off. Don't use them.
- **What was already handed over.** A brief or an imported conversation contains whatever was said in it.

For the strongest separation, keep confidential clients under a separate macOS user: their files, conversations, memory and logins are then out of reach of every program you run as yourself. Camp doesn't set that up.

### Shared memory

With claude-mem ≥13.37.0 installed for both tools (`npx claude-mem install --ide codex-cli`), each tool starts a session with what both recorded about this project. Its search tool covers every project on the machine, so the `camp` profile turns it off in Codex; Claude Code keeps it. Plain `codex` keeps it too. This removes the tool; it doesn't lock the data: asked about another project, Codex has found its way through claude-mem's local API and database. The optional [read barrier](#read-barrier) closes the database, and with a confidential folder listed also the API and the search tool in plain `codex`.

On macOS 27, Codex gets no memory until claude-mem's launcher is rebuilt: `bun upgrade` (1.4.1 or newer), then `npx claude-mem install`. `CLAUDE_MEM_LAUNCHER=node` fixes Claude Code only.

## Optional tools

Personal usage/cost observability (not part of this plugin):

- [`Gronsten/claude-usage-monitor`](https://github.com/Gronsten/claude-usage-monitor) — real-time token usage within the 5-hour window
- [`phuryn/claude-usage`](https://github.com/phuryn/claude-usage) — historical spend by session, day, and week

## Roadmap

Tracked upgrades (PM notifications + remote control, an alternative memory backend, Agent Teams, …) live in [`UPGRADES.md`](./UPGRADES.md).

## Repository structure

```text
claude-camp/
├── .claude-plugin/
│   ├── plugin.json          # plugin manifest ("camp")
│   └── marketplace.json     # marketplace catalog ("claude-camp")
├── skills/
│   ├── basecamp/
│   │   └── SKILL.md         # /basecamp
│   ├── kickcamp/
│   │   └── SKILL.md         # /kickcamp
│   └── handoff/
│       └── SKILL.md         # /camp:handoff; installed for Codex as camp-handoff
├── codex/
│   ├── camp-codex.cjs       # what Codex runs: hook, resume (copied to ~/.codex/camp/)
│   ├── camp-codex.test.js
│   └── camp.rules           # command approvals for Codex
├── .github/workflows/
│   └── test.yml             # hook + script tests on ubuntu / macos / windows × Node 20 / 24
├── hooks/
│   ├── hooks.json           # SessionStart → inject the persona (main session only); Stop → switch marker, Codex projects only
│   ├── pmcamp-persona.js
│   └── pmcamp-persona.test.js
├── rules/                   # bundled convention rules (copied into .claude/rules/)
│   ├── core.md              # every project: English-only, graph before Grep, impact analysis
│   ├── node.md              # Node backend (NestJS/Fastify/Express)
│   ├── python.md            # Python backend (FastAPI)
│   └── mongodb.md           # MongoDB data modeling (Mongoose/Beanie)
├── workflows/               # PmCamp's gates, copied into .claude/camp/workflows/ (read on demand)
│   ├── readiness.md         # before milestones are confirmed: READY / GAPS
│   └── milestone-close.md   # before "done": criterion → evidence, PASS / CONCERNS / FAIL / WAIVED
├── project-agents/
│   └── general-purpose.md   # opt-in override, copied into .claude/agents/ (not a plugin agent)
├── scripts/
│   ├── camp.js              # /basecamp: copy audit, stamped copies, memory size, version check
│   ├── camp.test.js
│   ├── codex-setup.js       # camp.js codex install | status | remove | confidential, the read barrier
│   ├── codex-setup.test.js
│   ├── claude-md-cleanup.js # /basecamp refresh: superseded camp lines in CLAUDE.md
│   └── claude-md-cleanup.test.js
├── PmCamp.persona.md        # PM persona (canonical)
├── PmCamp.md                # stub imported by project CLAUDE.md
├── UPGRADES.md              # roadmap / backlog
├── LICENSE                  # MIT
└── README.md
```

## License

[MIT](./LICENSE) © thaiha
