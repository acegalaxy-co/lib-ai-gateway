#!/usr/bin/env bash
# SubagentStop hook (no matcher — fires for every subagent). Merge of
# stop-verdict-record.sh + subagent-stop-ledger.sh — parse payload once:
#   (a) append 1 dòng ledger (kèm verdict) vào .claude/state/orchestrator-ledger.md + rotate 200 dòng
#   (b) nếu text có VERDICT: APPROVE|REVISE → ghi .claude/state/last-verdict
#       SECURITY-VERDICT: PASS|BLOCK → .claude/state/last-security-verdict
#       QA-VERDICT: PASS|FAIL        → .claude/state/last-qa-verdict
#   (c) append metrics JSONL vào ~/.cache/claude-code-lib-ai-gateway/orchestration.jsonl
# Advisory-only, luôn exit 0.
set -euo pipefail

# harness off-switch — set HARNESS_DELEGATE=0 in .claude/settings.local.json to disable
[ "${HARNESS_DELEGATE:-1}" = "0" ] && exit 0

payload=$(cat)
command -v jq >/dev/null 2>&1 || exit 0

agent_id=$(echo "$payload" | jq -r '.agent_id // "?"' 2>/dev/null) || exit 0
subagent_type=$(echo "$payload" | jq -r '.agent_type // "?"' 2>/dev/null) || exit 0
session_id=$(echo "$payload" | jq -r '.session_id // "?"' 2>/dev/null) || session_id="?"
text=$(echo "$payload" | jq -r '
  .last_assistant_message
  // .transcript_summary
  // (. | tostring)
  // empty' 2>/dev/null || true)

project_dir="${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}"
state_dir="$project_dir/.claude/state"
mkdir -p "$state_dir"

ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)

# ── parse verdict once — dùng cho cả ledger + last-verdict + metrics ───────
verdict="-"
if [ -n "$text" ]; then
  v=$(echo "$text" | grep -oE 'VERDICT:[[:space:]]*(APPROVE|REVISE)' | tail -1 | grep -oE 'APPROVE|REVISE' || true)
  [ -n "$v" ] && verdict="$v"
fi
# SECURITY-VERDICT / QA-VERDICT: chỉ nhận dòng đứng riêng (line-anchored) —
# câu trích contract "SECURITY-VERDICT: PASS|BLOCK" KHÔNG khớp. Dòng cuối thắng.
# SHA (7–40 hex) tuỳ chọn trên cùng dòng sau verdict: "PASS a1b2c3d" / "PASS sha=a1b2c3d".
# parse_line_verdict <label> <alt> → in "<VERDICT> <sha|->" hoặc rỗng.
parse_line_verdict() {
  local label="$1" alt="$2" line v rest sha
  line=$(printf '%s\n' "$text" | tr -d '\r' | grep -E "^[[:space:]]*${label}:[[:space:]]*(${alt})([[:space:]].*)?\$" | tail -1 || true)
  [ -n "$line" ] || return 0
  v=$(printf '%s' "$line" | sed -E "s/^[[:space:]]*${label}:[[:space:]]*(${alt}).*/\\1/")
  rest=$(printf '%s' "$line" | sed -E "s/^[[:space:]]*${label}:[[:space:]]*(${alt})//")
  sha=$(printf '%s' "$rest" | LC_ALL=C tr -c '0-9A-Za-z' '\n' | grep -E '^[0-9a-fA-F]{7,40}$' | head -1 | tr 'A-F' 'a-f' || true)
  printf '%s %s' "$v" "${sha:--}"
}
sec_verdict="-"; sec_sha="-"
qa_verdict="-";  qa_sha="-"
if [ -n "$text" ]; then
  r=$(parse_line_verdict 'SECURITY-VERDICT' 'PASS|BLOCK')
  if [ -n "$r" ]; then sec_verdict="${r%% *}"; sec_sha="${r#* }"; fi
  r=$(parse_line_verdict 'QA-VERDICT' 'PASS|FAIL')
  if [ -n "$r" ]; then qa_verdict="${r%% *}"; qa_sha="${r#* }"; fi
fi

# ── (a) ledger append + rotate ──────────────────────────────────────────────
# Skip entirely when payload had no agent_id — avoids junk "agent_id=?" lines.
ledger="$state_dir/orchestrator-ledger.md"
if [ "$agent_id" != "?" ]; then
  echo "- [$ts] subagent done: agent_id=$agent_id type=$subagent_type session=$session_id verdict=$verdict sec=$sec_verdict qa=$qa_verdict" >>"$ledger"

  if [ -f "$ledger" ]; then
    line_count=$(wc -l <"$ledger" | tr -d ' ')
    if [ "${line_count:-0}" -gt 200 ]; then
      tmp="$ledger.tmp.$$"
      tail -n 200 "$ledger" >"$tmp" && mv "$tmp" "$ledger"
    fi
  fi
fi

# ── (b) verdict record ──────────────────────────────────────────────────────
if [ "$verdict" != "-" ]; then
  echo "$verdict $ts" > "$state_dir/last-verdict"
fi
if [ "$sec_verdict" != "-" ]; then
  echo "$sec_verdict $ts $sec_sha" > "$state_dir/last-security-verdict"
fi
if [ "$qa_verdict" != "-" ]; then
  echo "$qa_verdict $ts $qa_sha" > "$state_dir/last-qa-verdict"
fi

# ── (c) metrics JSONL — skip khi không có agent_id ──────────────────────────
if [ "$agent_id" != "?" ]; then
  cache_dir="${HOME}/.cache/claude-code-lib-ai-gateway"
  mkdir -p "$cache_dir" 2>/dev/null && jq -nc \
    --arg ts "$ts" \
    --arg agent_id "$agent_id" \
    --arg type "$subagent_type" \
    --arg verdict "$verdict" \
    '{ts:$ts, agent_id:$agent_id, type:$type, verdict:$verdict}' \
    >>"$cache_dir/orchestration.jsonl" 2>/dev/null || true
fi

exit 0
