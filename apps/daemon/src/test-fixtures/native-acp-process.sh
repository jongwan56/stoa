#!/bin/sh
if [ "${1:-}" = "--version" ]; then
  printf '%s\n' 'ACP fixture 1.0.0'
  exit 0
fi
printf '%s' "$PPID" > "$HOME/acp-parent"
prompt_id=''
mode_prefix='https://agentclientprotocol.com/protocol/session-modes'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      if [ "${STOA_ACP_VENDOR_FIXTURE:-}" = cursor ]; then
        case "$line" in *'"parameterizedModelPicker":true'*) ;; *) exit 30 ;; esac
      fi
      if [ "${STOA_ACP_REQUIRE_ELICITATION:-}" = 1 ]; then
        case "$line" in *'"elicitation":{"form":{}}'*) ;; *) exit 34 ;; esac
      fi
      load_session="${STOA_ACP_LOAD_SESSION:-true}"
      fork_cap=''
      [ "${STOA_ACP_FORK:-}" = 1 ] && fork_cap=',"fork":{}'
      agent_version="${STOA_ACP_AGENT_VERSION:-1}"
      [ -f "$HOME/acp-agent-version" ] && agent_version=$(cat "$HOME/acp-agent-version")
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":%s,"promptCapabilities":{"image":true},"sessionCapabilities":{"list":{},"close":{}%s}},"agentInfo":{"name":"fixture","version":"%s"}}}\n' "$id" "$load_session" "$fork_cap" "$agent_version"
      ;;
    *'"method":"session/new"'*)
      session_id="${STOA_ACP_SESSION_ID:-fixture-acp}"
      if [ "${STOA_COPILOT_FIXTURE:-}" = 1 ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s","modes":{"currentModeId":"%s#agent","availableModes":[{"id":"%s#agent","name":"Agent"},{"id":"%s#plan","name":"Plan"},{"id":"%s#autopilot","name":"Autopilot"}]},"configOptions":[{"id":"allow_all","type":"select","currentValue":"off"}]}}\n' "$id" "$session_id" "$mode_prefix" "$mode_prefix" "$mode_prefix" "$mode_prefix"
      elif [ "${STOA_ACP_VENDOR_FIXTURE:-}" = antigravity ]; then
        agy_model='gemini-4-neon'
        agy_thought='high'
        agy_mode='default'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s","models":{"currentModelId":"gemini-4-neon-high","availableModels":[{"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},{"modelId":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"},{"modelId":"gemini-4-neon-medium","name":"Gemini 4 Neon (Medium)"},{"modelId":"gemini-4-neon-low","name":"Gemini 4 Neon (Low)"},{"modelId":"claude-opus-5-5-low","name":"Claude Opus 5.5 (Low)"},{"modelId":"claude-opus-5-5-medium","name":"Claude Opus 5.5 (Medium)"},{"modelId":"claude-opus-5-5-high","name":"Claude Opus 5.5 (High)"},{"modelId":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"}]},"modes":{"currentModeId":"default","availableModes":[{"id":"default","name":"Default"},{"id":"accept-edits","name":"Accept edits"},{"id":"auto","name":"Auto"},{"id":"plan","name":"Plan"}]},"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"},{"value":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"}]},{"id":"thought_level","name":"Thinking Level","category":"thought_level","type":"select","currentValue":"high","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"},{"value":"xhigh","name":"Extra"}]},{"id":"mode","name":"Mode","category":"mode","type":"select","currentValue":"default","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"},{"value":"auto","name":"Auto"},{"value":"plan","name":"Plan"}]}]}}\n' "$id" "$session_id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s","modes":{"currentModeId":"agent","availableModes":[{"id":"agent","name":"Agent"},{"id":"review","name":"Review"}]}}}\n' "$id" "$session_id"
      fi
      if [ "${STOA_ACP_VENDOR_FIXTURE:-}" = kiro ]; then
        printf '%s\n' '{"jsonrpc":"2.0","method":"_kiro.dev/commands/available","params":{"commands":[{"name":"/clear"}],"prompts":[{"name":"explain","serverName":"skill:local","meta":{"hint":"a subject"}}]}}'
      fi
      ;;
    *'"method":"session/load"'*)
      if [ -n "${STOA_ACP_LOAD_ERROR:-}" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"error":%s}\n' "$id" "$STOA_ACP_LOAD_ERROR"
        continue
      fi
      load_id=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      [ -n "$load_id" ] || load_id="${STOA_ACP_SESSION_ID:-fixture-acp}"
      if [ "${STOA_ACP_FALLBACK_REPLAY:-}" = 1 ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"ask me"}}}}\n' "$load_id"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"tool_call","toolCallId":"call_replay_q","name":"ask_question","title":"Run ask_question","kind":"other","status":"pending","rawInput":{"questions":[{"question":"Pick scope?","options":["(Recommended) Blackout only","Full away mode"],"is_multi_select":false}]}}}}\n' "$load_id"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"\\nPick scope?\\n- [1] (Recommended) Blackout only\\n- [2] Full away mode\\n"}}}}\n' "$load_id"
      elif [ "${STOA_ACP_IMAGE_REPLAY:-}" = 1 ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"first prompt"}}}}\n' "$load_id"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"first reply"}}}}\n' "$load_id"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"second prompt with image"}}}}\n' "$load_id"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"second reply"}}}}\n' "$load_id"
      else
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"previous request"}}}}\n' "$load_id"
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"previous reply"}}}}\n' "$load_id"
      fi
      if [ "${STOA_ACP_VENDOR_FIXTURE:-}" = antigravity ]; then
        agy_model='gemini-4-neon'
        agy_thought='high'
        agy_mode='default'
        printf '{"jsonrpc":"2.0","id":%s,"result":{"models":{"currentModelId":"gemini-4-neon-high","availableModels":[{"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},{"modelId":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"},{"modelId":"gemini-4-neon-medium","name":"Gemini 4 Neon (Medium)"},{"modelId":"gemini-4-neon-low","name":"Gemini 4 Neon (Low)"},{"modelId":"claude-opus-5-5-low","name":"Claude Opus 5.5 (Low)"},{"modelId":"claude-opus-5-5-medium","name":"Claude Opus 5.5 (Medium)"},{"modelId":"claude-opus-5-5-high","name":"Claude Opus 5.5 (High)"},{"modelId":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"}]},"modes":{"currentModeId":"default","availableModes":[{"id":"default","name":"Default"},{"id":"accept-edits","name":"Accept edits"},{"id":"auto","name":"Auto"},{"id":"plan","name":"Plan"}]},"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"},{"value":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"}]},{"id":"thought_level","name":"Thinking Level","category":"thought_level","type":"select","currentValue":"high","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"},{"value":"xhigh","name":"Extra"}]},{"id":"mode","name":"Mode","category":"mode","type":"select","currentValue":"default","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"},{"value":"auto","name":"Auto"},{"value":"plan","name":"Plan"}]}]}}\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      fi
      ;;
    *'"method":"session/list"'*)
      case "$line" in
        *'"cursor":"next"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"sessions":[{"sessionId":"second","cwd":"%s","title":"Yesterday","updatedAt":"2026-11-20T01:00:00Z"}]}}\n' "$id" "$HOME" ;;
        *) printf '{"jsonrpc":"2.0","id":%s,"result":{"sessions":[{"sessionId":"first","cwd":"%s","title":"Today","updatedAt":"2026-11-21T01:00:00Z"}],"nextCursor":"next"}}\n' "$id" "$HOME" ;;
      esac
      ;;
    *'"method":"session/fork"'*)
      printf '%s\n' "$line" >> "$HOME/acp-fork-requests"
      if [ "${STOA_ACP_FORK_SAME:-}" = 1 ]; then
        fork_id=$(printf '%s' "$line" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p')
      else
        fork_count=$(( ${fork_count:-0} + 1 ))
        fork_id="${STOA_ACP_FORK_ID:-forked-acp}-${fork_count}"
      fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s"}}\n' "$id" "$fork_id"
      ;;
    *'"method":"session/close"'*)
      printf '%s\n' "$line" >> "$HOME/acp-probe-closed"
      if [ "${STOA_ACP_CLOSE_ERROR:-}" = 1 ]; then
        printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"close refused"}}\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      fi
      ;;
    *'"method":"cursor/list_available_models"'*)
      [ "${NO_BROWSER:-}" = true ] || exit 31
      printf '{"jsonrpc":"2.0","id":%s,"result":{"models":[{"value":"example","name":"Example","configOptions":[{"category":"thought_level","currentValue":"high","options":[{"value":"high","name":"High"}]}]}]}}\n' "$id"
      ;;
    *'"method":"session/set_mode"'*)
      if [ "${STOA_COPILOT_FIXTURE:-}" = 1 ]; then
        case "$line" in
          *'"modeId":"'"$mode_prefix"'#agent"'*) printf 'agent\n' >> "$HOME/mode-changes" ;;
          *'"modeId":"'"$mode_prefix"'#plan"'*) printf 'plan\n' >> "$HOME/mode-changes" ;;
          *) exit 28 ;;
        esac
        printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
        continue
      fi
      case "$line" in
        *'"modeId":"review"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id" ;;
        *) exit 22 ;;
      esac
      ;;
    *'"method":"session/set_config_option"'*'"configId":"allow_all"'*|*'"configId":"allow_all"'*'"method":"session/set_config_option"'*)
      case "$line" in
        *'"value":"on"'*) value=on ;;
        *'"value":"off"'*) value=off ;;
        *) exit 29 ;;
      esac
      printf '%s\n' "$value" >> "$HOME/mode-changes"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":[{"id":"allow_all","type":"select","currentValue":"%s"}]}}\n' "$id" "$value"
      ;;
    *'"method":"session/set_config_option"'*)
      if [ "${STOA_ACP_VENDOR_FIXTURE:-}" = antigravity ]; then
        cfg_id=$(printf '%s' "$line" | sed -n 's/.*"configId":"\([^"]*\)".*/\1/p')
        cfg_val=$(printf '%s' "$line" | sed -n 's/.*"value":"\([^"]*\)".*/\1/p')
        if [ "${STOA_AGY_REJECT_MODE:-}" = "$cfg_val" ] && [ "$cfg_id" = mode ]; then
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"mode unavailable"}}\n' "$id"
          continue
        fi
        printf '%s=%s\n' "$cfg_id" "$cfg_val" >> "$HOME/agy-config-changes"
        case "$cfg_id" in
          model)
            agy_model="$cfg_val"
            case "$agy_model" in
              gemini-pro-orchestrator-neon) agy_thought='' ;;
              claude-opus-5-5) [ "$agy_thought" = xhigh ] && agy_thought='medium'; [ -z "$agy_thought" ] && agy_thought='medium' ;;
              *) [ -z "$agy_thought" ] && agy_thought='high' ;;
            esac
            ;;
          thought_level) agy_thought="$cfg_val" ;;
          mode) agy_mode="$cfg_val" ;;
        esac
        model_opt='{"id":"model","name":"Model","category":"model","type":"select","currentValue":"'"$agy_model"'","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"},{"value":"claude-opus-5-5","name":"Claude Opus 5.5"},{"value":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"}]}'
        mode_opt='{"id":"mode","name":"Mode","category":"mode","type":"select","currentValue":"'"$agy_mode"'","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"},{"value":"auto","name":"Auto"},{"value":"plan","name":"Plan"}]}'
        if [ -n "$agy_thought" ]; then
          if [ "$agy_model" = claude-opus-5-5 ]; then
            thought_opt=',{"id":"thought_level","name":"Thinking Level","category":"thought_level","type":"select","currentValue":"'"$agy_thought"'","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"}]}'
          else
            thought_opt=',{"id":"thought_level","name":"Thinking Level","category":"thought_level","type":"select","currentValue":"'"$agy_thought"'","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"},{"value":"xhigh","name":"Extra"}]}'
          fi
        else
          thought_opt=''
        fi
        printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":[%s%s,%s]}}\n' "$id" "$model_opt" "$thought_opt" "$mode_opt"
      else
        printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Fixture method unavailable"}}\n' "$id"
      fi
      ;;
    *'"method":"session/prompt"'*'outcome-probe-'*)
      case "$line" in
        *'outcome-probe-max_tokens'*) reason=max_tokens ;;
        *'outcome-probe-max_turn_requests'*) reason=max_turn_requests ;;
        *'outcome-probe-refusal'*) reason=refusal ;;
        *'outcome-probe-error'*)
          printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Native ACP turn error"}}\n' "$id"
          continue
          ;;
        *) exit 32 ;;
      esac
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"%s"}}\n' "$id" "$reason"
      ;;
    *'"method":"session/cancel"'*)
      canceled_approval=false
      printf '%s\n' '{"jsonrpc":"2.0","id":778,"method":"session/request_permission","params":{"sessionId":"fixture-acp","toolCall":{"toolCallId":"late-approval","status":"pending","title":"Late approval"},"options":[]}}'
      ;;
    *'"id":777'*'"outcome":"cancelled"'*) canceled_approval=true ;;
    *'"id":778'*'"outcome":"cancelled"'*)
      [ "$canceled_approval" = true ] || exit 33
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$prompt_id"
      ;;
    *'"method":"session/prompt"'*'fork-turn-1'*)
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      if [ "${STOA_ACP_MESSAGE_IDS:-}" = 1 ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","messageId":"step-1","content":{"type":"text","text":"FIRST"}}}}\n' "$sid"
      else
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"FIRST"}}}}\n' "$sid"
      fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'fork-turn-2'*)
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      if [ "${STOA_ACP_MESSAGE_IDS:-}" = 1 ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","messageId":"step-3","content":{"type":"text","text":"SECOND"}}}}\n' "$sid"
      else
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"SECOND"}}}}\n' "$sid"
      fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'fork-inflight-start'*)
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      inflight_fork_prompt="$id"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","messageId":"step-5","content":{"type":"text","text":"STREAMING"}}}}\n' "$sid"
      ;;
    *'"method":"session/prompt"'*'steer-first'*)
      steered_prompt="$id"
      ;;
    *'"method":"session/prompt"'*'steer-second'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$steered_prompt"
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"STEERED"}}}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'background-overlap-start'*)
      update() {
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":%s}}\n' "$1"
      }
      update '{"sessionUpdate":"tool_call","toolCallId":"bg-overlap","title":"sleep 30","kind":"execute","status":"in_progress"}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"FIRST"}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'background-overlap-next'*)
      update() {
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":%s}}\n' "$1"
      }
      update '{"sessionUpdate":"tool_call_update","toolCallId":"bg-overlap","status":"completed"}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"SECOND"}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      update '{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"late thought 1"}}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"LATE 1"}}'
      update '{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"late thought 2"}}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"LATE 2"}}'
      ;;
    *'"method":"session/prompt"'*'background-probe'*)
      update() {
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":%s}}\n' "$1"
      }
      update '{"sessionUpdate":"tool_call","toolCallId":"bg","title":"sleep 12","kind":"execute","status":"in_progress"}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"STARTED"}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      update '{"sessionUpdate":"tool_call_update","toolCallId":"bg","status":"completed"}'
      update '{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"thinking"}}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"FINISHED"}}'
      update '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"!"}}'
      update '{"sessionUpdate":"agent_message_chunk","messageId":"two","content":{"type":"text","text":"second"}}'
      update '{"sessionUpdate":"agent_message_chunk","messageId":"two","content":{"type":"text","text":"."}}'
      ;;
    *'"method":"session/prompt"'*'subagent-probe'*)
      # agy reports invoke_subagent done at once; the subagent's work is only in its records.
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      brain="$HOME/.gemini/antigravity-cli/brain"
      child=497bab18-6a9e-4885-9a44-14678bebdb3d
      mkdir -p "$brain/$sid/.system_generated/subagents" "$brain/$child/.system_generated/messages" "$brain/$child/.system_generated/logs"
      printf '{"conversationId":"%s","subagentDescriptor":{"typeName":"research","role":"File Reader"},"state":"SUBAGENT_STATE_ALIVE","spawnStepIndex":2}\n' "$child" > "$brain/$sid/.system_generated/subagents/$child.json"
      printf '{"sender":"%s","timestamp":"2026-12-02T01:43:30Z","content":"Read README.md.","sourceMetadata":{"tool":{"toolCall":{"id":"call_sub","name":"invoke_subagent"}}}}\n' "$sid" > "$brain/$child/.system_generated/messages/m1.json"
      log="$brain/$child/.system_generated/logs/transcript.jsonl"
      printf '{"step_index":0,"type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-12-02T01:43:30Z","content":"<SYSTEM_MESSAGE>\\n[Message] timestamp=t sender=%s priority=P content=Read README.md.\\n</SYSTEM_MESSAGE>"}\n' "$sid" > "$log"
      printf '%s\n' '{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T01:43:31Z","tool_calls":[{"name":"read_file","args":{"Path":"\"/w/README.md\""}}]}' >> "$log"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"tool_call","toolCallId":"call_sub","name":"invoke_subagent","title":"Run invoke_subagent","kind":"other","status":"in_progress","rawInput":{"Prompt":"Read README.md.","Role":"File Reader","TypeName":"research"}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_sub","name":"invoke_subagent","status":"completed"}}}\n' "$sid"
      sleep 0.5
      printf '%s\n' '{"step_index":2,"type":"GENERIC","status":"DONE","created_at":"2026-12-02T01:43:32Z","content":"Showing lines 1-1 of 1\n1: # probe"}' >> "$log"
      printf '%s\n' '{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T01:43:33Z","content":"It says # probe."}' >> "$log"
      sleep 2
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'compact-probe'*)
      logs="$HOME/.gemini/antigravity-cli/brain/$STOA_ACP_SESSION_ID/.system_generated/logs"
      mkdir -p "$logs"
      printf '%s\n' '{"step_index":20,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-12-01T14:33:20Z","content":"<USER_REQUEST>\ncompact-probe\n</USER_REQUEST>"}' >> "$logs/transcript.jsonl"
      printf '%s\n' '{"step_index":21,"source":"SYSTEM","type":"CHECKPOINT","created_at":"2026-12-01T14:33:21Z","input_tokens":900,"cache_read_tokens":100,"content":"# Resuming from a compaction"}' >> "$logs/transcript.jsonl"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'image-probe'*)
      printf '%s\n' "$line" >> "$HOME/acp-image-prompts"
      if [ "${STOA_ACP_VENDOR_FIXTURE:-}" = antigravity ] && [ -n "${STOA_ACP_SESSION_ID:-}" ]; then
        brain="$HOME/.gemini/antigravity-cli/brain/$STOA_ACP_SESSION_ID"
        mkdir -p "$brain/.system_generated/logs" "$brain/.user_uploaded"
        case "$line" in
          *'image-probe-delayed'*)
            img="$brain/.user_uploaded/uploaded_media_delayed.png"
            printf 'DELAYED_PNG' > "$img"
            (
              sleep 0.25
              printf '{"step_index":10,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\\nimage-probe-delayed\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\n","media":[{"mime_type":"image/png","uri":"%s"}]}\n' "$img" >> "$brain/.system_generated/logs/transcript.jsonl"
            ) &
            sleep 0.6
            ;;
          *)
            img="$brain/.user_uploaded/uploaded_media_live.png"
            printf 'LIVE_PNG' > "$img"
            printf '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\\nimage-probe\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\n","media":[{"mime_type":"image/png","uri":"%s"}]}\n' "$img" >> "$brain/.system_generated/logs/transcript.jsonl"
            ;;
        esac
      fi
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Saw the image"}}}}\n' "${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*'elicitation-question-probe'*)
      prompt_id="$id"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"tool_call","toolCallId":"call_q","name":"ask_question","title":"Run ask_question","kind":"other","status":"in_progress","rawInput":{"questions":[{"question":"Pick scope?","options":["(Recommended) Blackout, gamma 0","Away mode"],"is_multi_select":false},{"question":"Triggers?","options":["Menu bar","CLI"],"is_multi_select":true}]}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":790,"method":"elicitation/create","params":{"sessionId":"%s","toolCallId":"call_q","mode":"form","message":"The agent has 2 questions.","requestedSchema":{"type":"object","properties":{"q1":{"type":"string","title":"Pick scope?","oneOf":[{"const":"1","title":"(Recommended) Blackout, gamma 0"},{"const":"2","title":"Away mode"}]},"q1_other":{"type":"string","title":"Other","description":"Optional free-form answer to: Pick scope?"},"q2":{"type":"array","title":"Triggers?","items":{"anyOf":[{"const":"1","title":"Menu bar"},{"const":"2","title":"CLI"}]}},"q2_other":{"type":"string","title":"Other","description":"Optional free-form answer to: Triggers?"}}}}}\n' "$sid"
      ;;
    *'"method":"session/prompt"'*'elicitation-decline-probe'*)
      prompt_id="$id"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","id":791,"method":"elicitation/create","params":{"sessionId":"%s","toolCallId":"call_q_decline","mode":"form","message":"The agent has a question.","requestedSchema":{"type":"object","properties":{"q1":{"type":"string","title":"Continue?","oneOf":[{"const":"1","title":"Yes"},{"const":"2","title":"No"}]}}}}}\n' "$sid"
      ;;
    *'"method":"session/prompt"'*'elicitation-unsupported-probe'*)
      prompt_id="$id"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","id":792,"method":"elicitation/create","params":{"sessionId":"%s","mode":"url","message":"Sign in externally","url":"https://example.com/auth"}}\n' "$sid"
      ;;
    *'"method":"session/prompt"'*'unknown-request-probe'*)
      prompt_id="$id"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","id":793,"method":"custom/dialog","params":{"sessionId":"%s","message":"Confirm custom dialog"}}\n' "$sid"
      ;;
    *'"method":"session/prompt"'*'chat-fallback-probe'*)
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"tool_call","toolCallId":"call_fb","name":"ask_question","title":"Run ask_question","kind":"other","status":"pending","rawInput":{"questions":[{"question":"Color?","options":["Red","Blue"],"is_multi_select":false}]}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"\\nColor?\\n- [1] Red\\n- [2] Blue\\n"}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
      ;;
    *'"id":790'*)
      printf '%s\n' "$line" > "$HOME/acp-elicitation-answer"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"tool_call_update","toolCallId":"call_q","name":"ask_question","title":"Run ask_question","kind":"other","status":"completed"}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Elicitation accepted"}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id"
      ;;
    *'"id":791'*)
      printf '%s\n' "$line" > "$HOME/acp-elicitation-decline"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Elicitation declined"}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id"
      ;;
    *'"id":792'*)
      printf '%s\n' "$line" > "$HOME/acp-elicitation-unsupported"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Unsupported declined"}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id"
      ;;
    *'"id":793'*)
      printf '%s\n' "$line" > "$HOME/acp-unknown-request-reply"
      sid="${STOA_ACP_SESSION_ID:-fixture-acp}"
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Unknown declined"}}}}\n' "$sid"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id"
      ;;
    *'"method":"session/prompt"'*'terminal-probe'*)
      prompt_id="$id"
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":780,\"method\":\"fs/write_text_file\",\"params\":{\"sessionId\":\"fixture-acp\",\"path\":\"$HOME/acp-test.txt\",\"content\":\"one\\r\\ntwo\\r\\nthree\"}}"
      ;;
    *'"method":"session/prompt"'*)
      prompt_id="$id"
      printf '%s\n' '{"jsonrpc":"2.0","id":777,"method":"session/request_permission","params":{"sessionId":"fixture-acp","toolCall":{"toolCallId":"allow-test","status":"pending","title":"Native ACP permission","kind":"execute","rawInput":{"command":"printf ok"}},"options":[{"optionId":"allow","kind":"allow_once","name":"Allow once"}]}}'
      ;;
    *'"id":777'*)
      case "$line" in
        *'"optionId":"allow"'*) ;;
        *) exit 21 ;;
      esac
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Native ACP answer"}}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":{"sessionUpdate":"usage_update","used":1200,"size":200000}}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn","usage":{"inputTokens":900,"outputTokens":30,"cachedReadTokens":200,"totalTokens":1130}}}\n' "$prompt_id"
      ;;
    *'"id":780'*)
      case "$line" in *'"result":{}'*) ;; *) exit 23 ;; esac
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":781,\"method\":\"fs/read_text_file\",\"params\":{\"sessionId\":\"fixture-acp\",\"path\":\"$HOME/acp-test.txt\",\"line\":2,\"limit\":1}}"
      ;;
    *'"id":781'*)
      case "$line" in *'"content":"two"'*) ;; *) exit 24 ;; esac
      printf '%s\n' '{"jsonrpc":"2.0","id":782,"method":"terminal/create","params":{"sessionId":"fixture-acp","command":"printf prefix-tail","outputByteLimit":4}}'
      ;;
    *'"id":782'*)
      terminal_id=$(printf '%s' "$line" | sed -n 's/.*"terminalId":"\([^"]*\)".*/\1/p')
      [ -n "$terminal_id" ] || exit 25
      printf '{"jsonrpc":"2.0","id":783,"method":"terminal/wait_for_exit","params":{"sessionId":"fixture-acp","terminalId":"%s"}}\n' "$terminal_id"
      ;;
    *'"id":783'*)
      case "$line" in *'"exitCode":0'*) ;; *) exit 26 ;; esac
      printf '{"jsonrpc":"2.0","id":784,"method":"terminal/output","params":{"sessionId":"fixture-acp","terminalId":"%s"}}\n' "$terminal_id"
      ;;
    *'"id":784'*)
      case "$line" in *'"output":"tail"'*'"truncated":true'*) ;; *) exit 27 ;; esac
      printf '{"jsonrpc":"2.0","id":785,"method":"terminal/release","params":{"sessionId":"fixture-acp","terminalId":"%s"}}\n' "$terminal_id"
      ;;
    *'"id":785'*)
      printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture-acp","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Native ACP file and terminal answer"}}}}'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$prompt_id"
      ;;
    *)
      [ -z "$id" ] || printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Fixture method unavailable"}}\n' "$id"
      ;;
  esac
done
