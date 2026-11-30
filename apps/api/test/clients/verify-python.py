# /// script
# requires-python = ">=3.11"
# dependencies = ["openai==3.59.0", "langchain-openai==1.8.5"]
# ///
"""Run real client libraries against the loopback-only, mocked-provider test gateway."""

import json
import os
import sys
from urllib.parse import urlparse

from openai import OpenAI

BASE = os.environ["TEST_GATEWAY_URL"]
KEY = os.environ["TEST_PROJECT_KEY"]
MODEL = os.environ["TEST_MODEL_ALIAS"]
URL = urlparse(BASE)
assert URL.scheme == "http" and URL.hostname == "127.0.0.1" and URL.path == "/v1"

PROMPT = "Read the fixture"
RESULT = "fixture result"
ARGUMENTS = {"path": "example"}
FUNCTION = {
    "name": "read_fixture",
    "parameters": {
        "type": "object",
        "properties": {"path": {"type": "string"}},
        "required": ["path"],
    },
}


def check_openai():
    with OpenAI(base_url=BASE, api_key=KEY, max_retries=0, timeout=8) as client:
        settings = dict(model=MODEL, tools=[{"type": "function", "function": FUNCTION}],
                        max_completion_tokens=20, stream_options={"include_usage": True})
        history = [{"role": "user", "content": PROMPT}]
        call_id = name = arguments = ""
        usage = None
        with client.chat.completions.create(**settings, messages=history, stream=True) as events:
            for event in events:
                usage = event.usage or usage
                for choice in event.choices:
                    for call in choice.delta.tool_calls or []:
                        call_id = call.id or call_id
                        if call.function:
                            name = call.function.name or name
                            arguments += call.function.arguments or ""
        assert call_id and name == "read_fixture" and json.loads(arguments) == ARGUMENTS
        assert usage and usage.completion_tokens == 5
        history += [
            {"role": "assistant", "tool_calls": [
                {"type": "function", "id": call_id, "function": {"name": name, "arguments": arguments}}
            ]},
            {"role": "tool", "tool_call_id": call_id, "content": RESULT},
        ]
        with client.chat.completions.create(**settings, messages=history, stream=True) as events:
            answer = "".join(choice.delta.content or "" for event in events for choice in event.choices)
        assert answer == RESULT

        settings = dict(model=MODEL, tools=[{"type": "function", **FUNCTION, "strict": False}],
                        max_output_tokens=20, store=False)
        with client.responses.create(**settings, input=PROMPT, stream=True) as events:
            deltas = ""
            terminal = None
            for event in events:
                if event.type == "response.function_call_arguments.delta":
                    deltas += event.delta
                elif event.type == "response.completed":
                    terminal = event.response
        assert terminal and terminal.usage and terminal.usage.output_tokens == 5
        tool, = [item for item in terminal.output if item.type == "function_call"]
        assert tool.name == "read_fixture" and tool.arguments == deltas and json.loads(deltas) == ARGUMENTS
        followup = [
            {"role": "user", "content": PROMPT},
            {"type": "function_call", "call_id": tool.call_id, "name": tool.name, "arguments": tool.arguments},
            {"type": "function_call_output", "call_id": tool.call_id, "output": RESULT},
        ]
        with client.responses.create(**settings, input=followup, stream=True) as events:
            answer = "".join(event.delta for event in events if event.type == "response.output_text.delta")
        assert answer == RESULT


def check_langchain():
    from langchain_core.messages import HumanMessage, ToolMessage
    from langchain_openai import ChatOpenAI

    def consume(model, messages):
        combined = None
        for part in model.stream(messages):
            combined = part if combined is None else combined + part
        assert combined is not None
        return combined

    for responses in (False, True):
        model = ChatOpenAI(
            model=MODEL, base_url=BASE, api_key=KEY, max_tokens=20, max_retries=0, timeout=8,
            use_responses_api=responses, use_previous_response_id=False, stream_usage=True,
            **({"store": False, "output_version": "responses/v1"} if responses else {}),
        ).bind_tools([{"type": "function", "function": FUNCTION}], strict=False)
        user = HumanMessage(content=PROMPT)
        assistant = consume(model, [user])
        call, = assistant.tool_calls
        assert call["name"] == "read_fixture" and call["args"] == ARGUMENTS
        assert assistant.usage_metadata and assistant.usage_metadata["output_tokens"] == 5
        answer = consume(model, [user, assistant, ToolMessage(content=RESULT, tool_call_id=call["id"])])
        assert str(answer.text) == RESULT


{"openai": check_openai, "langchain": check_langchain}[sys.argv[1]]()
print("SDK_ROUNDTRIP_OK")
