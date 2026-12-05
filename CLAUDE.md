# Project Guidelines

<!-- BEGIN HARNESS RULES (managed by install.sh — do not edit inside) -->
## Quick links — rules QUAN TRỌNG

- ⭐⭐⭐ [~/.claude/rules/harness/common/vault-no-mcp.md](~/.claude/rules/harness/common/vault-no-mcp.md) — **P0**: Vault CRUD KHÔNG qua MCP, Notion API direct
- ⭐⭐⭐ [~/.claude/rules/harness/common/token-budget.md](~/.claude/rules/harness/common/token-budget.md) — **P0**: context-window budget
- [.claude/rules/project/git-workflow.md](.claude/rules/project/git-workflow.md) — branching, working branch rule, protected-branch deploy confirm, worktree, cleanup
- ⭐⭐⭐ [~/.claude/rules/harness/common/deploy-security.md](~/.claude/rules/harness/common/deploy-security.md) — **P0** deploy/publish: allowlist file public, nginx chặn dotfile/config, probe live sau deploy
- ⭐⭐⭐ [~/.claude/rules/harness/common/rbac-security.md](~/.claude/rules/harness/common/rbac-security.md) — **P0** app có RBAC: scan leak + chặn quyền trước push, probe route admin không cookie lúc deploy
- ⭐⭐⭐ [~/.claude/rules/harness/common/orchestrator.md](~/.claude/rules/harness/common/orchestrator.md) — **P0**: sửa gì ảnh hưởng orchestrator → verify harness gate còn chặn (không bị bypass) TRƯỚC push, mục Harness self-check trước push
- [~/.claude/rules/harness/common/feature-redflags.md](~/.claude/rules/harness/common/feature-redflags.md) — safe minimal changes + RED FLAGS cognitive wedge
- Thêm/sửa rule → đọc [~/.claude/rules/harness/common/rule-loading-policy.md](~/.claude/rules/harness/common/rule-loading-policy.md) trước (rule mới mặc định LAZY `paths:`)
- Ghi memory type project → mirror vào [.claude/memory-mirror/](.claude/memory-mirror/) (chỉ để xem/review qua git, KHÔNG nạp vào context) theo [~/.claude/rules/harness/common/memory-mirror.md](~/.claude/rules/harness/common/memory-mirror.md)
- ⭐⭐⭐ **Harness Architecture (P0)** — xem section dưới

## ⭐⭐⭐ Harness Architecture (P0 — đọc kỹ)

Profile **thin**: rule chung (common/ace) nạp từ tầng máy `~/.claude/rules/harness/` (cập nhật bằng `harness/install-global.sh`), không nằm trong repo này.

Hook chung của harness (gate/advisor) chạy từ tầng máy `~/.claude/harness/hooks/` (cài bằng `harness/install-global.sh`); `.claude/settings.json` gọi bằng lệnh fail-loud (thiếu file → chặn). Hook riêng của repo vẫn đặt ở `.claude/hooks/`.

Project follows **Anthropic Claude Code "Harness Engineer"** pattern. Mọi feature mới
BẮT BUỘC route qua 1 trong **5 surfaces** dưới đây. KHÔNG add ad-hoc scripts ngoài surface.

| Surface | Path | Khi nào dùng |
|---|---|---|
| **Skill (slash)** | `.claude/skills/<name>/SKILL.md` (gọi `/<name>`) | Workflow lặp lại user gõ `/<name>` |
| **Hook** | `.claude/hooks/<name>.sh` + wire `.claude/settings.json` (vd `protect-backup.sh`, `session-start.sh`) | Auto-action khi event (Pre/Post/SessionStart/Stop/SubagentStop) |
| **Subagent** | `.claude/agents/<name>.md` (vd `code-reviewer`, `delegate-sonnet`) | Persona isolated context |
| **MCP server** | `mcp-servers/<name>/` + `.mcp.json` ở root project (tạo khi cần) | External tool / structured I/O |
| **Permission deny** | `.claude/settings.json` `permissions.deny` | Hard guardrail (push prod, rm backup, edit `secrets/`, edit `.env`) |

**Quy trình thêm feature:**

1. **Identify surface** từ bảng. Không match → STOP, hỏi user.
2. **Implement** theo pattern surface đó.
3. **Wire** (hook → `.claude/settings.json`).
4. **Document** trong commit message rõ surface nào đã thêm.

**Hook exit code policy:**

- `exit 0` — advisory (log/inject context)
- `exit 2` — **BLOCK** (abort tool, AI buộc phải sửa) — surface stderr
- khác — error

**Skip mechanism (user-only):** prompt chứa `SKIP_HOOKS` / `BYPASS_<HOOK>` / "ignore <hook> safety" → hook exit 0 + log audit.

**Native rules loading.** Claude Code tự động khám phá Markdown trong `.claude/rules/`: rule không có `paths:` được nạp luôn; rule có `paths:` chỉ nạp khi đọc file khớp glob. Rules cung cấp instructions, không phải executable hooks hay permission enforcement. Feature logic → 5 surfaces ở trên; governance → rules.

**Harness rules (bundled, self-contained).** Mọi session PHẢI đọc + tuân thủ trước khi action:
- [~/.claude/rules/harness/common/](~/.claude/rules/harness/common/) — invariant guardrails (general/ngôn ngữ, secret, vault, budget, orchestrator, delegate, git, red-flags, rule-loading, memory-mirror). Managed by harness install.sh: **overwrite** khi re-sync — KHÔNG sửa trực tiếp trong project (sửa upstream ở harness repo).
- [.claude/rules/project/](.claude/rules/project/) — rule riêng repo, LAZY trừ khi vượt gate P0-mọi-turn; install.sh **giữ nguyên** khi re-sync.
<!-- END HARNESS RULES -->
