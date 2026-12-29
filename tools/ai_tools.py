"""Structured tools an AI can request during a staff-assisted reply."""

import json
from urllib.request import Request, urlopen

ASK_STAFF = "ask_staff"
QUESTION_TYPES = ("yes_no", "text")
MAX_QUESTIONS = 5
ACCOUNT_TOOLS = ("account", "payments", "receipts", "service_issues")


def fetch_website_message_context(url, run_token):
    """Read the current message context with the active run's scoped API credential."""
    request = Request(url, headers={"Authorization": f"Bearer {run_token}", "Accept": "application/json"})
    with urlopen(request, timeout=5) as response:
        return json.load(response)


def fetch_account_records(context_url, run_token, tool):
    """Read one approved view of the verified account attached to this message."""
    if tool not in ACCOUNT_TOOLS:
        raise ValueError("Unknown account tool.")
    return fetch_website_message_context(f"{context_url}/tools/{tool}", run_token)


STAFF_QUESTION_SCHEMA = {
    "type": "object",
    "properties": {
        "type": {"type": "string", "enum": list(QUESTION_TYPES)},
        "question": {"type": "string", "minLength": 1, "maxLength": 500},
    },
    "required": ["type", "question"],
    "additionalProperties": False,
}


def staff_question(arguments):
    """Validate a tool request before it can become a question card."""
    if not isinstance(arguments, dict):
        raise ValueError("Missing staff question arguments.")
    kind = arguments.get("type")
    question = arguments.get("question")
    if (kind not in QUESTION_TYPES or not isinstance(question, str)
            or not question.strip() or len(question) > 500 or "\0" in question):
        raise ValueError("Invalid staff question.")
    return {"type": kind, "question": question.strip()}


def display_answer(value):
    if isinstance(value, bool):
        return "Yes" if value else "No"
    return value


def staff_tool_turns(sources):
    """Resume the conversation with the request and its staff-supplied tool result."""
    messages = []
    for source in sources:
        messages.extend((
            {"role": "assistant", "content": json.dumps({
                "action": ASK_STAFF,
                ASK_STAFF: {key: source[key] for key in ("type", "question")},
            }, ensure_ascii=False)},
            {"role": "user", "content": json.dumps({
                "tool_result": ASK_STAFF, "source_id": source["source_id"],
                "answer": source["answer"],
            }, ensure_ascii=False)},
        ))
    return messages
