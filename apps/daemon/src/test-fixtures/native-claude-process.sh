#!/bin/sh
if [ "${1:-}" = "--version" ]; then
  printf '%s\n' '2.1.327 (Claude Code)'
  exit 0
fi
session='00000000-0000-4000-8000-000000000001'
native=''
for arg in "$@"; do
  case "$arg" in
    --session-id=*) session="${arg#--session-id=}" ;;
    --permission-prompt-tool=stdio) native=1 ;;
  esac
done
if [ -z "$native" ]; then
  printf 'unexpected fixture launch: %s\n' "$*" >&2
  exit 22
fi
printf '%s' "$PPID" > "$HOME/provider-parent"
while IFS= read -r line; do
  case "$line" in
    *'"type":"control_request"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"request_id":"\([^"]*\)".*/\1/p')
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"commands":[],"models":[],"account":{}}}}\n' "$id"
      ;;
    *'"type":"user"'*)
      printf '{"type":"system","subtype":"init","session_id":"%s","model":"fixture","tools":[]}\n' "$session"
      printf '%s\n' '{"type":"control_request","request_id":"fixture-approval","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"printf fixture"},"tool_use_id":"fixture-tool"}}'
      ;;
    *'"type":"control_response"'*)
      case "$line" in
        *'"behavior":"allow"'*'"request_id":"fixture-approval"'*|*'"request_id":"fixture-approval"'*'"behavior":"allow"'*) ;;
        *) exit 23 ;;
      esac
      printf '{"type":"assistant","uuid":"00000000-0000-4000-8000-000000000002","session_id":"%s","parent_tool_use_id":null,"message":{"id":"answer","type":"message","role":"assistant","model":"fixture","content":[{"type":"text","text":"Native Claude answer"}],"usage":{"input_tokens":1,"output_tokens":2}}}\n' "$session"
      printf '{"type":"result","subtype":"success","uuid":"00000000-0000-4000-8000-000000000003","session_id":"%s","is_error":false,"result":"Native Claude answer","duration_ms":1,"duration_api_ms":1,"num_turns":1,"total_cost_usd":0,"usage":{"input_tokens":1,"output_tokens":2},"stop_reason":"end_turn"}\n' "$session"
      ;;
  esac
done
