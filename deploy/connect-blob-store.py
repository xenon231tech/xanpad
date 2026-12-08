#!/usr/bin/env python3
"""Connect the existing public Vercel Blob store 'xanpad-images' to the
xanpad project (materializes BLOB_READ_WRITE_TOKEN as an env var for the
/api/upload serverless function) for production AND preview.

Same pattern as the Erase Launchpad create-blob-store.py; the store
already exists (store_2eS0Svd0Ln7K9vkP), so this script only connects it.
"""
import json
import sys
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.vercel.com"
TEAM_ID = "team_tyAYJqnkNlm1Wn8MES9wYfHU"
PROJECT_ID = "prj_58kvFvtZAolml0W6rLMufodxOXEk"
STORE_ID = "store_2eS0Svd0Ln7K9vkP"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def req_json(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Accept", "application/json")
    if data is not None:
        r.add_header("Content-Type", "application/json")
    add_surrogate_to_request(r, "custom.vercel", allowed_hosts=["api.vercel.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(r, timeout=120) as resp:
            body_text = resp.read().decode("utf-8")
            # NOTE: the connect endpoint can return an empty body on
            # success (seen on the erase-launchpad connect too) — treat
            # empty as success and verify via the connections/env APIs.
            if not body_text.strip():
                return resp.status, None
            return resp.status, json.loads(body_text)
    except urllib.error.HTTPError as e:
        print("HTTP", e.code, "on", method, path)
        print(e.read().decode()[:2000])
        raise


# 1. Confirm the store exists.
status, store = req_json("GET", f"/v1/storage/stores/{STORE_ID}?teamId={TEAM_ID}")
print("get store: HTTP", status)
print(json.dumps(store, indent=2)[:1200])

# 2. Connect to the project for production + preview.
for env in ("production", "preview"):
    status, conn = req_json(
        "POST",
        f"/v1/storage/stores/{STORE_ID}/connections?teamId={TEAM_ID}",
        {"projectId": PROJECT_ID, "environment": env},
    )
    print(f"connect store ({env}): HTTP", status)
    print(json.dumps(conn, indent=2)[:2000])

# 3. List the project's env vars to confirm BLOB_READ_WRITE_TOKEN landed.
status, envs = req_json(
    "GET", f"/v9/projects/{PROJECT_ID}/env?teamId={TEAM_ID}"
)
print("list env: HTTP", status)
for e in envs.get("envs", []):
    print("env:", e.get("key"), "type:", e.get("type"),
          "targets:", e.get("target"))
print("STORE_ID:", STORE_ID)
