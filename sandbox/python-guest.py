import json
import sys
from textwrap import indent


MAX_ARGS = 16 * 1024
MAX_FRAME = 512 * 1024
MAX_RESULT = 16 * 1024
source = sys.stdin.buffer
protocol = sys.stdout.buffer
sys.stdout = sys.stderr


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def send(message):
    protocol.write(encode(message) + b"\n")
    protocol.flush()


def receive():
    line = source.readline(MAX_FRAME + 1)
    if not line.endswith(b"\n") or len(line) > MAX_FRAME:
        raise ValueError("Invalid protocol frame")
    return json.loads(line)


def invoke(name, args, json_result):
    if args is None:
        args = {}
    if not isinstance(name, str) or not isinstance(args, dict):
        raise TypeError("Expected a tool name and JSON object")
    if len(encode(args)) > MAX_ARGS:
        raise ValueError("Tool arguments exceed 16 KiB")
    send({"type": "call", "name": name, "args": args, "json": json_result})
    reply = receive()
    if not reply["ok"]:
        raise RuntimeError(reply["error"])
    return reply["value"]


def call(name, args=None):
    return invoke(name, args, False)


def call_json(name, args=None):
    return invoke(name, args, True)


try:
    request = receive()
    MAX_FRAME = max(MAX_FRAME, request["replyBytes"] + 16)
    body = request["code"]
    scope = {}
    exec(compile("def run(call, call_json):\n" + indent(body, "    ", lambda _: True), "<script>", "exec"), scope)
    result = encode(scope["run"](call, call_json))
    if len(result) > MAX_RESULT:
        raise ValueError("Script result exceeds 16 KiB")
    protocol.write(b'{"type":"result","value":' + result + b"}\n")
    protocol.flush()
except Exception as error:
    message = str(error).encode("utf-8", errors="replace")[:1024].decode("utf-8", errors="ignore")
    send({"type": "error", "error": message or type(error).__name__})
