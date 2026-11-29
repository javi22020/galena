# AGENTS.md

Guidelines for coding agents working on Galena.

## Project principles

- Keep it lightweight: Galena runs with `npx` and installs nothing else. Prefer the platform, the standard library and existing dependencies over new packages. Watch bundle size, startup time and memory.
- Use pnpm: Don't use `npm` or `yarn` to install packages or run scripts, and don't commit other lockfiles (`package-lock.json`, `yarn.lock`).
- Stay provider-agnostic: Agents integrate through the Agent Client Protocol (ACP). Don't add code, defaults, wording or UI that favours or depends on a specific agent or model provider (Claude, Codex, Antigravity, etc.); provider-specific behaviour goes through ACP or user configuration.
- Stay cross-platform: Galena must work on Linux, macOS and Windows. Don't rely on platform-specific shells, commands, paths or line endings.

## Workflow & decisions

- Ask before making architectural or design decisions: This includes new modules, data formats, public APIs, UI behaviour and changes to how files in the vault or `.galena/` are stored. When several reasonable approaches exist, lay out the options with their trade-offs and let the user choose.
- Ask before touching dependencies: Don't add, remove or upgrade runtime or dev dependencies without approval. When proposing one, explain why it's needed, its size/bundle impact and what the alternative without it would be.
- Be transparent: Report your approach, files touched, trade-offs and assumptions. Don't make silent changes.
- Keep diffs focused: Match the existing structure and style, avoid unrelated refactors or formatting churn, and leave no dead code, debug logs, commented-out blocks or placeholder TODOs.
- Keep tests in sync: Create, update or delete tests whenever behaviour is added, changed or removed.

## Library documentation

- Read the latest docs before using a library: Before writing or changing code that relies on a library or tool (ACP SDK, Hono, CodeMirror, React, Tailwind CSS, Vite, Vitest, tsdown, oxlint, etc.), read its current official documentation instead of relying on memory or older examples. APIs, options and recommended patterns change between major versions.
- Match the installed version: Check the version in `package.json` and `pnpm-lock.yaml`, and use the docs for that version. When in doubt, the type definitions and changelog in `node_modules` are the source of truth.
- Don't upgrade to follow the docs: If the docs describe an API that's newer than the installed version, ask before upgrading (see *Ask before touching dependencies*).

## Verification

Run the relevant checks with `pnpm` after making changes:

- `pnpm lint` (oxlint)
- `pnpm typecheck` (TypeScript (`tsc --noEmit`))
- `pnpm test` (Vitest (`vitest run`))
- `pnpm build` (bundle CLI and UI (`tsdown && vite build`))
