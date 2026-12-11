---
schemaVersion: 1
id: codex
client: codex
version: 1
verifiedAt: 2026-12-11
sources:
  - title: Codex AGENTS.md docs
    url: https://learn.chatgpt.com/docs/agent-configuration/agents-md
  - title: Codex / ChatGPT agent docs
    url: https://learn.chatgpt.com/docs
---

# Codex rubric

How Codex loads project files. Facts are the ones recorded in `docs/supported-formats.md` (AGENTS.md chain and size cap checked 2026-12-11, skills 2026-10-15). User-level files (`~/.codex`) are not read by this tool.

## agents-md-chain

- **Applies to:** `AGENTS.md` and `AGENTS.override.md` from the repo root down to a directory.
- **Statement:** In each directory from the root down, Codex checks `AGENTS.override.md`, then `AGENTS.md`, includes at most one file per directory, and combines them in root-to-directory order.
- **Source:** https://learn.chatgpt.com/docs/agent-configuration/agents-md
- **Check:** A deeper `AGENTS.md` contradicts a parent in the same chain; Codex sees both. Quote both lines. Kind `contradiction`; `clients` includes `codex`.
- **Severity hint:** `error` when both cannot be followed; otherwise `warning`.

## agents-override

- **Applies to:** directories with both `AGENTS.override.md` and `AGENTS.md`.
- **Statement:** Codex uses only the first non-empty file in a directory, so a non-empty `AGENTS.override.md` replaces `AGENTS.md` there; other clients still read that `AGENTS.md`.
- **Source:** https://learn.chatgpt.com/docs/agent-configuration/agents-md
- **Check:** The stacks or diagnostics show an `AGENTS.md` replaced by an override, and it holds guidance other clients get but Codex does not. Quote the `AGENTS.md` lines. Kind `client-divergence`.
- **Severity hint:** `warning`; `info` when the split looks intended.

## project-doc-size-cap

- **Applies to:** the Codex `AGENTS.md` chain.
- **Statement:** Codex skips empty files and stops adding files once the combined size reaches `project_doc_max_bytes` (32 KiB by default). Whether the file that crosses the limit is cut or dropped is not documented.
- **Source:** https://learn.chatgpt.com/docs/agent-configuration/agents-md
- **Check:** The deterministic `codex-project-doc-cap` diagnostic already reports the crossing; do not repeat it. Report important guidance in a file at or past the cap that Codex may never see while other clients do. Quote that guidance. Kind `client-divergence`.
- **Severity hint:** `warning`.

## skill-roots

- **Applies to:** skills under `.codex/skills/` and `.agents/skills/`.
- **Statement:** Codex discovers skills under `.codex/skills/` and the shared `.agents/skills/`. When a skill body loads and the precedence among skills are not documented here.
- **Source:** https://learn.chatgpt.com/docs
- **Check:** Two skills that Codex discovers describe the same trigger (kind `activation-ambiguity`), or one skill exists in both roots with diverging text (kind `duplicate`). Quote the descriptions or the diverging lines.
- **Severity hint:** `warning`.
