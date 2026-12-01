---
name: gemini-orchestration
description: Multi-tier Gemini subagent orchestration guide for Portalarr. Establishes Orchestrator (Neon) as default root session, Orchestrator (Argon) for architectural escalation, the 4-layer hierarchy (L1 Deep Architect on Argon 4 with Gemini 4 Neon fallback, L2 Parallel Researchers, L3 Execution Worker, L4 QA Verifier on Gemini 4 Hydrogen), strict Gemini-only models, and quota preservation rules.
---

# Multi-Tier Gemini Subagent Orchestration Architecture

Portalarr leverages a strict, multi-tiered Google Gemini subagent and Orchestrator architecture designed to maximize execution speed, preserve flagship quota, prevent SQLite lockups, and ensure 100% code correctness.

## 🌟 Core Philosophy: "Orchestrator (Neon) Daily Driver, Orchestrator (Argon) on Escalation"

- **Root Session (`Orchestrator (Neon)` / `gemini-pro-orchestrator-neon`):** Locked to **Orchestrator (Neon)** by default, pairing **Gemini 4 Neon (High)** as the Planner with **Gemini 4 Hydrogen (High)** as the Executor. This handles 95%+ of daily engineering tasks quickly and cost-effectively.
- **Escalation Layer (`Orchestrator (Argon)` / `gemini-pro-orchestrator-g1-pro`):** Pairs **Gemini 4 Argon (High)** as the Planner with **Gemini 4 Hydrogen (High)** as the Executor. Called **only when deeply needed** for high-complexity system architecture, Prisma schema migrations, security isolation models, or difficult multi-file puzzles.
- **Quota Fallback:** If Gemini 4 Argon runs out of usage (HTTP 429 / resource exhausted), execution **automatically falls back to Gemini 4 Neon (High)** (with **Gemini 4 Hydrogen (High)** as secondary fallback) without interruption.
- **Strict Model Rule:** **ONLY Google Gemini models** are used throughout Portalarr (`gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator-g1-pro`, `gemini-4-argon-high`, `gemini-4-neon-high`, `gemini-4-hydrogen-high`, and `gemini-4-hydrogen-low`). Third-party models are forbidden.

---

## 🏛️ The 4-Layer Subagent Hierarchy

```
                   ┌──────────────────────────────────────────────┐
                   │           Root Orchestrator / User           │
                   │  (Orchestrator Neon: Neon + Hydrogen - Def)  │
                   └──────────────────────┬───────────────────────┘
                                          │
         ┌────────────────────────────────┼────────────────────────────────┐
         ▼                                ▼                                ▼
┌────────────────────┐          ┌────────────────────┐          ┌────────────────────┐
│ L1: Architect      │          │ L2: Researchers    │          │ L3: Execution      │
│ (Argon 4 / Pro)    │          │ (Hydrogen High/Low)│          │ (Hydrogen High)    │
│ Fallback: Neon     │          │ (1-3 in parallel)  │          │ (Pinky Worker)     │
└────────────────────┘          └────────────────────┘          └─────────┬──────────┘
                                                                          │
                                                                ┌─────────┴────────┐
                                                                ▼                  ▼
                                                          npm test            npm run build
                                                                │                  │
                                                                └─────────┬────────┘
                                                                          ▼
                                                                ┌────────────────────┐
                                                                │ L4: QA Verifier    │
                                                                │ (Hydrogen Low/High)│
                                                                │ Route / Git / DB   │
                                                                └────────────────────┘
```

### Layer 1: Deep Architect (`deep-architect`)
- **Primary Model:** Gemini 4 Argon (High) (`Model: "pro"`).
- **Fallback Model:** Gemini 4 Neon (High) (secondary: Gemini 4 Hydrogen High).
- **When to Invoke:**
  - Redesigning database schemas (`prisma/schema.prisma`).
  - Edge security architecture and Cloudflare proxy gate restructuring.
  - Designing brand-new subsystem integrations (e.g. new curation studios, billing gateways).
  - Diagnosing complex, intermittent race conditions.
- **When NOT to Invoke:**
  - Simple bug fixes, UI styling, adding buttons, updating text, or running tests.
- **Tools:** Read tools + subagent tools (cannot directly write files or run bash loops).

### Layer 2: Fast Parallel Researchers (`repo-researcher`)
- **Primary Model:** Gemini 4 Hydrogen (High) (`Model: "flash"`).
- **Light Alternative:** Gemini 4 Hydrogen (Low) (`Model: "flash_lite"`).
- **Concurrency:** Can launch 2–3 in parallel safely.
- **When to Invoke:**
  - Auditing multiple disparate modules simultaneously (e.g. Plex API + Seerr requests + Discord bot).
  - Tracing imports and verifying API signatures.
  - Gathering facts across documentation and skills.
- **Tools:** Strictly read-only (`view_file`, `search_web`, `read_url_content`). No file modifications.

### Layer 3: Autonomous Execution Worker (`execution-worker` / `pinky`)
- **Model:** Gemini 4 Hydrogen (High) (`Model: "flash"`).
- **Concurrency:** **STRICTLY 1 WORKER AT A TIME** for active coding and test runs.
- **Why Single-Threaded Execution:**
  - Prevents SQLite database write locks (`SQLITE_BUSY: database is locked`).
  - Prevents Next.js Turbopack cache corruption (`.next/` race conditions).
  - Avoids file collision and conflicting line replacements in `src/app/actions.ts`.
- **Self-Healing Protocol:**
  1. Applies precise code edits.
  2. Runs `cmd /c "npm test"`. If tests fail, diagnoses the stack trace, applies corrections, and reruns until 100% pass.
  3. Runs `cmd /c "npm run build"`. Verifies zero Turbopack/TypeScript errors.
  4. Returns a crisp, 10-line summary to the caller.

### Layer 4: Quality & Route Security Verifier (`qa-verifier`)
- **Primary Model:** Gemini 4 Hydrogen (Low) (`Model: "flash_lite"`).
- **Secondary Model:** Gemini 4 Hydrogen (High) (`Model: "flash"`).
- **When to Invoke:**
  - Auditing `src/proxy.ts` and `CLOUDFLARE_ADMIN_PATHS` to ensure any newly added API routes or pages are gated.
  - Checking `git status` for untracked files or leftover scratch artifacts.
  - Verifying SemVer version bumps in `package.json` and git commit hook compatibility.

---

## 🔔 Proactive User Model-Switching Notification Rule (Mandatory)

Because the root chat UI model selector directly controls whether turns consume **Orchestrator (Argon)** / Argon quota or **Orchestrator (Neon)** quota, ALWAYS notify the user when to toggle between models:
- **Switch TO Orchestrator (Argon)**: Recommend switching to **Orchestrator (Argon)** before laying out new subsystem architectures, complex Prisma schema migrations, or deep security/algorithmic designs.
- **Switch BACK to Orchestrator (Neon)**: Immediately notify the user to switch back to **Orchestrator (Neon)** as soon as the Argon architectural/backend foundation is complete—before writing large React UI pages, running `npm test`, or running `npm run build`.

---

## ⚡ Quota Depletion & Graceful Fallback Protocol

When calling Layer 1 (`deep-architect`) with `Model: "pro"`:
1. **Detection:** If the API returns a rate limit (HTTP 429), quota exhaustion, or timeout error:
2. **Immediate Fallback:** Do NOT crash or ask the user for a new key. Immediately fall back to **Gemini 4 Neon (High)** (with **Gemini 4 Hydrogen (High)** as secondary fallback).
3. **Prompt Adaptation:** When falling back from Argon, provide structured scaffolding:
   - Provide explicit file paths.
   - Enforce step-by-step reasoning: "Step 1: Analyze schema impact. Step 2: Formulate interface. Step 3: Output plan."
   - Structured constraints let Gemini 4 Neon and Hydrogen achieve near-Argon architectural accuracy with zero downtime.

---

## 🛠️ VS Code Tasks Integration

Located in [`.vscode/tasks.json`](../../../.vscode/tasks.json):
- `agy: Root Orchestrator (Orchestrator Neon - Default)`: Runs `agy --model gemini-pro-orchestrator-neon`.
- `agy: Deep Architect (Orchestrator Argon - Escalation)`: Runs `agy --model gemini-pro-orchestrator-g1-pro`.
- `agy: Direct Deep Architect (Gemini 4 Argon High)`: Runs `agy --model gemini-4-argon-high`.
- `agy: Fallback Architect (Gemini 4 Neon High - Quota Fallback)`: Runs `agy --model gemini-4-neon-high`.
- `agy: Parallel Worker / Pinky (Gemini 4 Hydrogen High)`: Runs `agy --model gemini-4-hydrogen-high`.
- `agy: Quick Task on Hydrogen (Print Mode)`: Runs `agy --model gemini-4-hydrogen-high --print "<prompt>"`.
- `agy: Light Recon & Search (Gemini 4 Hydrogen Low)`: Runs `agy --model gemini-4-hydrogen-low --print "<prompt>"`.
- `Portalarr: Run Integration Tests`: Runs `npm test`.
- `Portalarr: Production Build`: Runs `npm run build`.

---

## 🚨 Mandatory Task Completion Protocol (Strict SemVer)

To guarantee 100% reliability, quality control, and consistency, the following protocol MUST be executed across all agent turns:

### Step 0: Read Skill Upfront (Task Start)
Before editing or creating ANY files, call `read_file` on the relevant `.agents/skills/<skill>/SKILL.md` (e.g. `plex-api-expert`, `portalarr-ui`, `seerr-expert`, etc.) to load all architectural rules, API contracts, and edge cases into context. Never code on assumptions.

### The 5-Step Pre-Push Verification Battery
1. **Step 1: Integration Testing**: Execute `cmd /c "npm test"` (`scripts/verify-all.ts`). All test suites must pass (0 failures).
2. **Step 2: Production Build Verification**: Execute `cmd /c "npm run build"`. Ensure 100% clean compilation, zero TypeScript errors, and zero Turbopack runtime errors.
3. **Step 3: Edge Security & Cloudflare Policy Audit**: Whenever ANY page route (`src/app/**/page.tsx`) or API route (`src/app/api/**/route.ts`) is created, moved, or updated, register it in `src/lib/edge-policy-paths.ts` and inform the user.
4. **Step 4: Skills & Documentation Sync**: Review and update relevant `.agents/skills/` documents to record any new UI patterns, API contracts, formulas, or operational guidelines **BEFORE** committing.
5. **Step 5: SemVer Version Increment & Git Deployment Push**: Increment version in `package.json` according to SemVer (PATCH `+1` for fixes/polish, MINOR `+1` for features), stage all changes cleanly, commit with freshly incremented semantic version prefix (`[v<version>] feat/fix/chore(scope): message`), and push to `origin/dev` (or `origin/beta` for hotfixes). NEVER push to `prod` unless the user explicitly instructs.

---

### 🛑 Mandatory Extended Build Verification for Production Releases (`npm run test:extended`)

Whenever merging or pushing to the `prod` branch (production release environment), you MUST execute the 8-tier Extended Build Verification suite via `cmd /c "npm run test:extended"` (`scripts/verify-extended.ts`). Pushing to `prod` is strictly blocked unless all 8 tiers are 100% green:
1. **Tier 1: Prisma Schema & Database Build Integrity (`npx prisma validate`)**: Validates `prisma/schema.prisma` syntax, datasource readiness, and model constraints.
2. **Tier 2: Strict TypeScript Type Integrity (`npx tsc --noEmit`)**: Validates complete type safety with zero compiler errors across the entire codebase.
3. **Tier 3: Curation Presets & Schedule Validator (`scripts/test-all-presets.ts`)**: Audits all 49 curation presets, seasonal date ranges, and TMDb query definitions.
4. **Tier 4: AI Server Assistant & Security Guardrails (`scripts/test-ai-agent.ts`)**: Audits all 30 security guardrails, cross-user stream termination blocks, query extraction, and diagnostic tools.
5. **Tier 5: Payment Scraper Lookback & Financial Engine (`scripts/test-payment-lookback.ts`)**: Audits payment parsing, lookback retention, and settings synchronization (12 assertions).
6. **Tier 6: Plex User Matching & Identity Resolution (`scripts/test-plex-lookup.ts`)**: Audits identity collision guards, alphanumeric tokens, and user aliases (7 assertions).
7. **Tier 7: Core System & Architecture Verification Battery (`scripts/verify-all.ts`)**: Full integration test suites covering DB schema & Docker build parity, edge security, sync, navigation recovery, billing, subscriptions, and Suite 25 UI design-system regression checks.
8. **Tier 8: Production Turbopack Next.js Build (`next build`)**: 100% clean production compilation across all static and dynamic routes.
