#!/usr/bin/env bash
# Delegate edit task to Gemini via agy inside an isolated worktree.
# Usage: run-gemini.sh <feat-slug> "<task prompt>" [context-file...]
# Output: prints worktree path + diff summary; never auto-commits.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=_common.sh
source "$DIR/_common.sh"

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 <feat-slug> \"<task>\" [context-file...]" >&2
  exit 1
fi

FEAT="$1"; TASK="$2"; shift 2

scan_task_for_secrets "$TASK" || exit 1

load_env_chain
harden_cli_env
# agy uses its existing authenticated session.

WT="$(ensure_worktree delegate-gemini "$FEAT")"
delegate_log gemini "worktree: $WT"
trap 'delegate_log gemini "exit trap — cleaning empty worktree if clean"; cleanup_worktree_if_clean "$WT"' EXIT

# Hardcoded (2026-07-22): per-call probe spawned the CLI once per candidate
# model to find the "highest tier" — each spawn pays full CLI cold-start
# (~15-60s), so a cold cache made every delegate call take minutes. User
# picked a fixed default (baked in at harness-install time from the source
# repo's .env); override per-call: GEMINI_MODEL=<id>.
GEMINI_MODEL="${GEMINI_MODEL:-gemini-3.1-pro-preview}"

# agy is primary; the TOS-locked 9router Antigravity lane is opt-in/fallback only.
DELEGATE_ROUTE="${DELEGATE_GEMINI_ROUTE:-agy}"
case "$DELEGATE_ROUTE" in
  agy)
    if ! command -v agy >/dev/null 2>&1; then
      delegate_route gemini
      if [[ "$DELEGATE_ROUTE" != "9router" ]]; then
        delegate_log gemini "FAIL: agy not found and 9router is not configured"
        exit 2
      fi
      delegate_log gemini "WARN: agy not found — falling back to 9router"
    fi
    ;;
  9router)
    delegate_route gemini
    if [[ "$DELEGATE_ROUTE" != "9router" ]]; then
      delegate_log gemini "FAIL: requested 9router route is not configured"
      exit 2
    fi
    ;;
  *) delegate_log gemini "FAIL: DELEGATE_GEMINI_ROUTE must be agy or 9router"; exit 2 ;;
esac
GEMINI_9R_MODEL="${PROXY_GEMINI_MODEL:-ag/gemini-4-neon-medium}"
if [[ "$DELEGATE_ROUTE" == "9router" ]]; then
  if ! command -v claude >/dev/null 2>&1; then
    delegate_log gemini "FAIL: claude CLI not found for 9router route"
    exit 2
  fi
  delegate_log gemini "endpoint: 9router (model=$GEMINI_9R_MODEL)"
else
  delegate_log gemini "endpoint: agy (model=$GEMINI_MODEL)"
fi

# P0 deny-list: never pump secret-bearing files into prompts.
is_secret_path() {
  case "$1" in
    *.env|*.env.*|*/.env|*/.env.*|*/_vault_/*|_vault_/*|*/.env-bootstrap|.env-bootstrap) return 0 ;;
    *id_rsa*|*id_ed25519*|*.pem|*.key|*credentials*.json) return 0 ;;
    *.gpg|*.asc|*/.kube/*|*credentials*|*secret*) return 0 ;;
  esac
  return 1
}

# Build context block from optional paths (cap each file to keep prompt sane).
CTX=""
for p in "$@"; do
  if is_secret_path "$p"; then
    delegate_log gemini "REFUSED secret-bearing path: $p"
    exit 2
  fi
  if [[ -f "$p" ]]; then
    CTX+=$'\n\n--- FILE: '"$p"$' ---\n'
    CTX+="$(head -c 200000 "$p")"
  elif [[ -d "$p" ]]; then
    CTX+=$'\n\n--- DIR LISTING: '"$p"$' ---\n'
    # tách find/head: thư mục nhiều file → find (writer) có thể dính SIGPIPE khi head -200 đọc đủ rồi
    # exit sớm, pipefail biến thành lỗi 141 → script abort (set -e) dù find chạy đúng. <<< đọc từ file
    # tạm nội bộ, không qua pipe.
    _listing="$(find "$p" -maxdepth 3 -type f)"
    CTX+="$(head -200 <<<"$_listing")"
  fi
done

FULL_PROMPT="$TASK"
[[ -n "$CTX" ]] && FULL_PROMPT="$TASK"$'\n'"$CTX"

cd "$WT"

# Session-only file permissions confine agy to this worktree; shell/MCP stay denied.
if [[ "$DELEGATE_ROUTE" == "agy" ]]; then
  FULL_PROMPT+=$'\nUse file tools only inside the worktree. Never run shell commands: a denied tool aborts the run.'
  if command -v jq >/dev/null 2>&1; then
    AGY_SETTINGS="$(jq -cn --arg wt "${WT%/}/" '{permissions:{allow:[("read_file("+$wt+")"),("write_file("+$wt+")")]}}')"
  else
    # Worktree paths contain no quotes; escape backslashes for valid JSON.
    _AGY_WT="${WT%/}/"
    _AGY_WT="${_AGY_WT//\\/\\\\}"
    printf -v AGY_SETTINGS '{"permissions":{"allow":["read_file(%s)","write_file(%s)"]}}' "$_AGY_WT" "$_AGY_WT"
  fi
fi
# Enforce a wall-clock timeout as well as agy's headless print timeout.
DELEGATE_TIMEOUT_SECS="${DELEGATE_TIMEOUT_SECS:-600}"
_HEAD_BEFORE="$(git -C "$WT" rev-parse HEAD 2>/dev/null || echo "")"
_START_EPOCH="$(date +%s)"
set +e
if [[ "$DELEGATE_ROUTE" == "9router" ]]; then
  # Subshell keeps the 9router env off the wrapper's own env. Token travels via
  # env only — never argv, never the log. File tools only (no shell):
  # --tools limits the toolset, --allowedTools pre-approves it, and
  # --permission-mode dontAsk denies anything else without prompting.
  # --restricted = file tools confined to the worktree (cwd), user/project/local
  # settings files ignored (a prompt-injected run cannot plant hooks), and writes
  # to settings/git files are not auto-approved. Empty MCP config + --strict-mcp-config.
  _LOG_PTR="$(mktemp)"
  (
    unset $(compgen -e | grep -E '^(ANTHROPIC_|CLAUDE)' || true)
    export ANTHROPIC_AUTH_TOKEN="$PROXY_9ROUTER_TOKEN"
    unset PROXY_9ROUTER_TOKEN AI_9ROUTER_API_KEY AI_9ROUTER_TOKEN
    _B="${PROXY_9ROUTER_BASE_URL%/}"; _B="${_B%/v1}"; _B="${_B%/}"
    export ANTHROPIC_BASE_URL="$_B"
    export ANTHROPIC_MODEL="$GEMINI_9R_MODEL" ANTHROPIC_DEFAULT_HAIKU_MODEL="$GEMINI_9R_MODEL" \
           ANTHROPIC_DEFAULT_SONNET_MODEL="$GEMINI_9R_MODEL" ANTHROPIC_DEFAULT_OPUS_MODEL="$GEMINI_9R_MODEL"
    export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
    run_logged gemini "$FEAT" with_timeout "$DELEGATE_TIMEOUT_SECS" claude \
      -p "$FULL_PROMPT" --model "$GEMINI_9R_MODEL" --no-session-persistence \
      --restricted --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
      --tools "Read,Grep,Glob,Edit,Write" --allowedTools "Read,Grep,Glob,Edit,Write" \
      --permission-mode dontAsk
    _rs=$?
    printf '%s' "${DELEGATE_RUN_LOG:-}" > "$_LOG_PTR"
    exit "$_rs"
  )
  _GEMINI_STATUS=$?
  DELEGATE_RUN_LOG="$(cat "$_LOG_PTR" 2>/dev/null || true)"
  rm -f "$_LOG_PTR"
else
  run_logged gemini "$FEAT" with_timeout "$DELEGATE_TIMEOUT_SECS" agy \
    -p "$FULL_PROMPT" --model "$GEMINI_MODEL" --mode accept-edits \
    --print-timeout "${DELEGATE_TIMEOUT_SECS}s" --settings "$AGY_SETTINGS"
  _GEMINI_STATUS=$?
fi
set -e

delegate_log gemini "diff summary:"
git -C "$WT" diff --stat >&2 || true
report_run_status "$WT" "$_START_EPOCH"
delegate_log gemini "log saved: $DELEGATE_RUN_LOG"
echo "WORKTREE=$WT"
if ! check_no_new_commits "$WT" "$_HEAD_BEFORE"; then
  delegate_log gemini "FAIL: gemini auto-committed inside worktree"
  exit 1
fi
if [[ "$_GEMINI_STATUS" -eq 124 ]]; then
  delegate_log gemini "FAIL: gemini timed out after ${DELEGATE_TIMEOUT_SECS}s"
  exit 124
elif [[ "$_GEMINI_STATUS" -ne 0 ]]; then
  delegate_log gemini "FAIL: gemini exited $_GEMINI_STATUS"
  exit "$_GEMINI_STATUS"
fi

if [[ "$DELEGATE_ROUTE" == "agy" ]]; then
  if grep -q '^jetski: no output produced' "$DELEGATE_RUN_LOG"; then
    _AGY_PERMISSION="$(sed -n '/^jetski: no output produced/{s/.*required the "\([^"]*\)" permission.*/\1/p;q;}' "$DELEGATE_RUN_LOG")"
    delegate_log gemini "FAIL: agy denied a tool (${_AGY_PERMISSION:-unknown})"
    exit 3
  elif ! grep -vE '^\[delegate:(gemini|timeout) ' "$DELEGATE_RUN_LOG" | grep '[^[:space:]]' >/dev/null; then
    delegate_log gemini "FAIL: agy produced empty output"
    exit 3
  fi
fi
