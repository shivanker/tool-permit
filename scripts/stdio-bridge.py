#!/usr/bin/env python3
"""A stdio MCP server that passes every message to a tool-permit gateway.

Use it for an agent whose HTTP client gives up before the owner decides. The
gateway sends nothing, not even the response headers, while a call waits, and
some clients stop after a minute without headers (Antigravity does). Such an
agent starts this script as a local MCP server. The script sends each message
to the gateway over HTTP and waits for the answer for as long as it takes.

Usage: TOOL_PERMIT_KEY=<agent key> stdio-bridge.py URL
Example: stdio-bridge.py https://gateway.example.ts.net:3918/mcp

The key comes from the environment, so that it is not in the process list.

When the agent cancels a call or stops this script, the script closes the
connection of each waiting call. tool-permit then marks the request
abandoned, and a later approval runs nothing.

Limit: the script does not open the stream for messages that the tool server
starts on its own (the GET stream). Messages that the tool server sends while
it answers a call do pass.

It needs Python 3.8 or later, and nothing else.
"""

import http.client
import json
import os
import socket
import sys
import threading
import urllib.parse

# How long to wait for the TCP and TLS handshakes. Answers have no limit.
CONNECT_SECONDS = 30
# How much of an answer that is not JSON-RPC goes into the error message.
MAX_ERROR_TEXT = 500
# The JSON-RPC error code for a failure of this script or of the gateway.
BRIDGE_ERROR = -32000


def log(text):
    print("stdio-bridge: " + text, file=sys.stderr, flush=True)


class Bridge:
    def __init__(self, url, key, out):
        self.url = urllib.parse.urlsplit(url)
        self.key = key
        self.out = out
        self.out_lock = threading.Lock()
        self.lock = threading.Lock()
        # From the answer to `initialize`: what later requests must carry.
        self.session = None
        self.version = None
        # The connection of each request that waits, by the request ID.
        self.waiting = {}
        self.cancelled = set()

    def write(self, message):
        """Sends one message to the agent. Stdio messages have one line each."""
        with self.out_lock:
            self.out.write(json.dumps(message, separators=(",", ":")) + "\n")
            self.out.flush()

    def connect(self):
        port = self.url.port
        if self.url.scheme == "https":
            conn = http.client.HTTPSConnection(self.url.hostname, port, timeout=CONNECT_SECONDS)
        else:
            conn = http.client.HTTPConnection(self.url.hostname, port, timeout=CONNECT_SECONDS)
        conn.connect()
        # A held call is silent for hours. Keepalive probes notice a gateway
        # that went away, so the agent gets an error and does not wait on.
        sock = conn.sock
        sock.settimeout(None)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        for name, value in (("TCP_KEEPIDLE", 60), ("TCP_KEEPINTVL", 30), ("TCP_KEEPCNT", 4)):
            if hasattr(socket, name):
                sock.setsockopt(socket.IPPROTO_TCP, getattr(socket, name), value)
        return conn

    def handle(self, line):
        """Passes one message from the agent to the gateway, and the answer back."""
        try:
            message = json.loads(line)
        except ValueError:
            message = None
        is_request = isinstance(message, dict) and "method" in message and "id" in message
        key = json.dumps(message["id"]) if is_request else None
        if isinstance(message, dict) and message.get("method") == "notifications/cancelled":
            self.cancel(message)
        try:
            conn = self.connect()
        except (OSError, http.client.HTTPException) as error:
            self.fail(message, is_request, "cannot reach the tool-permit gateway: %s" % error)
            return
        if is_request:
            with self.lock:
                self.waiting[key] = conn
        answered = False
        try:
            answered = self.exchange(conn, line, message, is_request)
        except (OSError, http.client.HTTPException, ValueError) as error:
            with self.lock:
                cancelled = key in self.cancelled
            if not cancelled:
                self.fail(message, is_request, "the connection to the gateway failed: %s" % error)
            answered = True
        finally:
            if is_request:
                with self.lock:
                    self.waiting.pop(key, None)
                    self.cancelled.discard(key)
            conn.close()
        if is_request and not answered:
            self.fail(message, True, "the gateway closed the answer with no result")

    def exchange(self, conn, line, message, is_request):
        """Sends the message. Returns whether the agent got the answer to it."""
        headers = {
            "Authorization": "Bearer " + self.key,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        with self.lock:
            if self.session:
                headers["Mcp-Session-Id"] = self.session
            if self.version:
                headers["MCP-Protocol-Version"] = self.version
        path = self.url.path or "/"
        if self.url.query:
            path += "?" + self.url.query
        conn.request("POST", path, body=line.encode(), headers=headers)
        response = conn.getresponse()
        kind = (response.getheader("Content-Type") or "").split(";")[0].strip().lower()
        if response.status == 200 and kind == "text/event-stream":
            session = response.getheader("Mcp-Session-Id")
            answered = False
            for data in events(response):
                answer = json.loads(data)
                self.learn(message, answer, session)
                self.write(answer)
                answered = answered or is_answer(message, answer)
            return answered
        body = response.read()
        try:
            answer = json.loads(body)
        except ValueError:
            answer = None
        # A refusal of tool-permit is a JSON-RPC error with status 403. The
        # agent gets it only as the answer to a request: a notification has
        # no answer on stdio.
        refusal = is_request and is_answer(message, answer)
        if is_jsonrpc(answer) and (response.status == 200 or refusal):
            self.learn(message, answer, response.getheader("Mcp-Session-Id"))
            self.write(answer)
            return True
        if 200 <= response.status < 300:
            return not is_request
        text = body.decode("utf-8", "replace").strip()[:MAX_ERROR_TEXT]
        self.fail(message, is_request, "the gateway answered HTTP %d: %s" % (response.status, text))
        return True

    def learn(self, message, answer, session):
        """Keeps the session and the protocol version of an `initialize` answer."""
        if not isinstance(message, dict) or message.get("method") != "initialize":
            return
        result = answer.get("result") if isinstance(answer, dict) else None
        if not isinstance(result, dict):
            return
        with self.lock:
            self.session = session
            version = result.get("protocolVersion")
            self.version = version if isinstance(version, str) else None

    def cancel(self, notification):
        """Closes the connection of the call that the agent no longer waits for."""
        params = notification.get("params")
        if not isinstance(params, dict) or "requestId" not in params:
            return
        key = json.dumps(params["requestId"])
        with self.lock:
            conn = self.waiting.get(key)
            if conn is not None:
                self.cancelled.add(key)
        if conn is not None and conn.sock is not None:
            try:
                conn.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def fail(self, message, is_request, text):
        """Tells the agent that a request failed. Other failures go to the log."""
        log(text)
        if is_request:
            self.write({
                "jsonrpc": "2.0",
                "id": message["id"],
                "error": {"code": BRIDGE_ERROR, "message": "tool-permit stdio bridge: " + text},
            })


def is_jsonrpc(value):
    if isinstance(value, list):
        return bool(value) and all(is_jsonrpc(item) for item in value)
    return isinstance(value, dict) and value.get("jsonrpc") == "2.0"


def is_answer(message, answer):
    """Whether `answer` is the result or the error of the request `message`."""
    if not isinstance(message, dict) or not isinstance(answer, dict):
        return False
    return "method" not in answer and "id" in answer and answer["id"] == message.get("id")


def events(response):
    """Yields the data of each event of a server-sent event stream."""
    data = []
    while True:
        line = response.readline()
        if not line:
            break
        line = line.decode("utf-8", "replace").rstrip("\r\n")
        if line == "":
            if data:
                yield "\n".join(data)
            data = []
        elif line.startswith("data:"):
            data.append(line[5:][1:] if line[5:6] == " " else line[5:])
    if data:
        yield "\n".join(data)


def main():
    key = os.environ.get("TOOL_PERMIT_KEY", "")
    if len(sys.argv) != 2 or sys.argv[1].startswith("-"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    url = urllib.parse.urlsplit(sys.argv[1])
    if url.scheme not in ("http", "https") or not url.hostname:
        log("bad URL. Example: https://gateway.example.ts.net:3918/mcp")
        return 2
    if not key or any(c.isspace() or ord(c) < 33 or ord(c) > 126 for c in key):
        log("set TOOL_PERMIT_KEY to the agent's key")
        return 2
    bridge = Bridge(sys.argv[1], key, sys.stdout)
    for line in sys.stdin:
        line = line.strip()
        if line:
            threading.Thread(target=bridge.handle, args=(line,), daemon=True).start()
    # The agent closed the input. Leaving closes the connection of each call
    # that still waits, so tool-permit marks those requests abandoned.
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
