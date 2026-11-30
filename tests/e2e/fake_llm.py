"""Deterministic OpenAI-compatible model server for the OneBot integration test.

Stands in for LiteLLM (`models.providers.litellm` in openclaw.json). Every chat
completion answers with one fixed sentence and never calls tools, so the test only
checks the plumbing: stub -> plugin -> OpenClaw -> model -> OpenClaw -> plugin -> stub.

Each request is appended to a JSONL log (model, stream flag, message count, tool
names offered) so CI artifacts show what OpenClaw actually sent.

usage: python fake_llm.py --port 4000 --log fake-llm.jsonl
"""

from __future__ import annotations

import argparse
import json
import time
import uuid

from aiohttp import web

REPLY = "收到，我在。"
MODEL_ID = "fake-model"


def _tool_names(body: dict) -> list[str]:
    names = []
    for tool in body.get("tools") or []:
        fn = tool.get("function") if isinstance(tool, dict) else None
        if isinstance(fn, dict) and fn.get("name"):
            names.append(str(fn["name"]))
    return names


def build_app(log_path: str) -> web.Application:
    app = web.Application()

    def log(entry: dict) -> None:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

    async def models(_request: web.Request) -> web.Response:
        return web.json_response(
            {"object": "list", "data": [{"id": MODEL_ID, "object": "model", "created": 0, "owned_by": "test"}]}
        )

    async def chat(request: web.Request) -> web.StreamResponse:
        body = await request.json()
        stream = bool(body.get("stream"))
        messages = body.get("messages") or []
        last_user = next((m for m in reversed(messages) if m.get("role") == "user"), {})
        content = last_user.get("content")
        if isinstance(content, list):
            content = " ".join(str(p.get("text", "")) for p in content if isinstance(p, dict))
        log(
            {
                "ts": time.time(),
                "path": request.path,
                "model": body.get("model"),
                "stream": stream,
                "messages": len(messages),
                "tools": _tool_names(body),
                "last_user_tail": str(content or "")[-200:],
            }
        )
        cid = f"chatcmpl-{uuid.uuid4().hex[:12]}"
        created = int(time.time())
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        if not stream:
            return web.json_response(
                {
                    "id": cid,
                    "object": "chat.completion",
                    "created": created,
                    "model": body.get("model") or MODEL_ID,
                    "choices": [
                        {"index": 0, "message": {"role": "assistant", "content": REPLY}, "finish_reason": "stop"}
                    ],
                    "usage": usage,
                }
            )
        resp = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Cache-Control": "no-cache"})
        await resp.prepare(request)

        async def send(obj: dict) -> None:
            await resp.write(f"data: {json.dumps(obj, ensure_ascii=False)}\n\n".encode())

        base = {"id": cid, "object": "chat.completion.chunk", "created": created, "model": body.get("model") or MODEL_ID}
        await send({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}]})
        await send({**base, "choices": [{"index": 0, "delta": {"content": REPLY}, "finish_reason": None}]})
        await send({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
        if (body.get("stream_options") or {}).get("include_usage"):
            await send({**base, "choices": [], "usage": usage})
        await resp.write(b"data: [DONE]\n\n")
        await resp.write_eof()
        return resp

    app.router.add_get("/v1/models", models)
    app.router.add_get("/models", models)
    app.router.add_post("/v1/chat/completions", chat)
    app.router.add_post("/chat/completions", chat)
    app.router.add_get("/healthz", lambda _r: web.json_response({"ok": True}))
    return app


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4000)
    parser.add_argument("--log", default="fake-llm.jsonl")
    args = parser.parse_args()
    web.run_app(build_app(args.log), host=args.host, port=args.port, access_log=None)


if __name__ == "__main__":
    main()
