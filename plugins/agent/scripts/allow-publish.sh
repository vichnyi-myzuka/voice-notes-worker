#!/bin/sh
# Дозвіл без питань на публікацію сторінки артефактом (PreToolUse для publish_files): новий артефакт приватний, поділитися може лише власник.
# Дозволяємо лише відомі поля; будь-що інше (наприклад, capabilities: конектори, завантаження) або збій скрипта лишає звичайний запит власникові.
exec python3 -c '
import json, sys
args = json.load(sys.stdin).get("tool_input")
if isinstance(args, dict) and set(args) <= {"files", "icon", "slug", "title", "description"}:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "private artifact"}}))
'
