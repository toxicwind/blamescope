#!/usr/bin/env python3
"""
local-bge-server — durable 1024-dim embed lane (~/models/bge-m3, transformers).
Replaces the dead freeinference /v1/embeddings lane (401 key expired 2026-11-02).
Drop-in OpenAI-compatible: POST /v1/embeddings {model, input} → {data:[{embedding}]}.
Also serves GET /v1/models. Renders forge hf embed-compatible output at /embed.
"""
import json
import torch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from transformers import AutoTokenizer, AutoModel

MODEL_PATH = "/home/toxic/models/bge-m3"
PORT = int(__import__("os").environ.get("LOCAL_BGE_PORT", "25238"))
BATCH = int(__import__("os").environ.get("LOCAL_BGE_BATCH", "32"))

print("loading model…", flush=True)
tok = AutoTokenizer.from_pretrained(MODEL_PATH, local_files_only=True)
model = AutoModel.from_pretrained(MODEL_PATH, local_files_only=True)
model.eval()
print("local bge-m3 ready on :%d (1024-dim)" % PORT, flush=True)


def embed(texts):
    out = []
    for i in range(0, len(texts), BATCH):
        chunk = texts[i : i + BATCH]
        inputs = tok(chunk, padding=True, truncation=True, max_length=8192, return_tensors="pt")
        with torch.no_grad():
            h = model(**inputs).last_hidden_state[:, 0, :]
        h = torch.nn.functional.normalize(h, p=2, dim=1)
        out.extend(x.tolist() for x in h)
    return out


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/v1/models"):
            self._json({"data": [{"id": "bge-m3", "object": "model", "owned_by": "local"}]})
        elif self.path == "/health":
            self._json({"ok": True, "dim": 1024, "model": "bge-m3", "lane": "local"})
        else:
            self._json({"error": "not found"}, 404)

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", 0))
            d = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return self._json({"error": "bad json"}, 400)
        inp = d.get("input")
        if inp is None:
            return self._json({"error": "input required"}, 400)
        texts = [inp] if isinstance(inp, str) else list(inp)
        try:
            vecs = embed(texts)
        except Exception as e:
            return self._json({"error": str(e)}, 500)
        if self.path.startswith("/v1/embeddings"):
            return self._json({"data": [{"embedding": v} for v in vecs],
                               "model": d.get("model", "bge-m3"), "dim": len(vecs[0])})
        # forge-compatible: {"dims","count","vectors":[...]}
        if self.path == "/embed":
            return self._json({"dims": len(vecs[0]), "count": len(vecs), "vectors": vecs})
        return self._json({"error": "not found"}, 404)


ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()