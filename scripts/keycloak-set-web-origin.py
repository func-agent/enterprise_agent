#!/usr/bin/env python3
"""给已存在的 Keycloak realm 里的 eap-webui 客户端补上（或移除）回调地址。

为什么需要这个：realm 用 `--import-realm` 导入，但 **realm 已存在时 Keycloak 会跳过导入**，
所以换 IP 后重建容器也不会更新客户端的 redirectUris ⇒ 登录报
`Invalid parameter: redirect_uri`。这里直接走管理 API 改白名单。

用法：
  补上：python3 scripts/keycloak-set-web-origin.py http://14.153.224.196:5173
  移除：python3 scripts/keycloak-set-web-origin.py --remove http://14.153.222.152:5173
"""
import json
import os
import sys
import urllib.parse
import urllib.request

BASE = os.environ.get("KC_BASE_URL", "http://127.0.0.1:8082")
REALM = os.environ.get("KEYCLOAK_REALM", "enterprise")
CLIENT_ID = os.environ.get("KEYCLOAK_WEB_CLIENT_ID", "eap-webui")
COMPOSE_ENV = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "deploy", "compose", ".env")


def admin_credentials():
    user = os.environ.get("KC_ADMIN_USER") or os.environ.get("KEYCLOAK_ADMIN")
    pwd = os.environ.get("KC_ADMIN_PASSWORD") or os.environ.get("KEYCLOAK_ADMIN_PASSWORD")
    if not user or not pwd:
        with open(COMPOSE_ENV, encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("KEYCLOAK_ADMIN="):
                    user = line.split("=", 1)[1].strip()
                if line.startswith("KEYCLOAK_ADMIN_PASSWORD="):
                    pwd = line.split("=", 1)[1].strip()
    return user or "admin", pwd or ""


def token() -> str:
    user, pwd = admin_credentials()
    payload = urllib.parse.urlencode({
        "grant_type": "password", "client_id": "admin-cli", "username": user, "password": pwd, "scope": "openid",
    }).encode()
    req = urllib.request.Request(f"{BASE}/realms/master/protocol/openid-connect/token", data=payload,
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read())["access_token"]


def main() -> int:
    args = sys.argv[1:]
    remove = False
    if args and args[0] == "--remove":
        remove = True
        args = args[1:]
    origin = args[0] if args else ""
    if not origin:
        print("用法：python3 scripts/keycloak-set-web-origin.py <控制台 origin，如 http://14.153.224.196:5173>")
        print("      python3 scripts/keycloak-set-web-origin.py --remove <要移除的 origin>")
        return 2
    origin = origin.rstrip("/")
    tk = token()
    base = f"{BASE}/admin/realms/{REALM}/clients"
    req = urllib.request.Request(f"{base}?clientId={urllib.parse.quote(CLIENT_ID)}", headers={"Authorization": f"Bearer {tk}"})
    with urllib.request.urlopen(req) as resp:
        clients = json.loads(resp.read())
    if not clients:
        print(f"找不到客户端 {CLIENT_ID}")
        return 1
    client = clients[0]
    uris = list(client.get("redirectUris", []))
    origins = list(client.get("webOrigins", []))
    want_uri = f"{origin}/*"
    want_origin = origin
    if remove:
        if want_uri not in uris and want_origin not in origins:
            print("客户端白名单里没有该地址，无需改动。")
            return 0
        uris = [item for item in uris if item != want_uri]
        origins = [item for item in origins if item != want_origin]
        print(f"已更新客户端 {CLIENT_ID}：")
        print(f"  redirectUris -= {want_uri}")
        print(f"  webOrigins   -= {want_origin}")
    else:
        changed = False
        if want_uri not in uris:
            uris.append(want_uri)
            changed = True
        if want_origin not in origins:
            origins.append(want_origin)
            changed = True
        if not changed:
            print("客户端白名单已含该地址，无需改动。")
            return 0
        print(f"已更新客户端 {CLIENT_ID}：")
        print(f"  redirectUris += {want_uri}")
        print(f"  webOrigins   += {want_origin}")
    client["redirectUris"] = uris
    client["webOrigins"] = origins
    body = json.dumps(client).encode()
    put = urllib.request.Request(f"{base}/{client['id']}", data=body, method="PUT",
                                 headers={"Authorization": f"Bearer {tk}", "Content-Type": "application/json"})
    with urllib.request.urlopen(put) as resp:
        resp.read()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
