#!/usr/bin/env python3
"""第三方 Python 验签示例（可选 ES256 断言，C4#3）。

    python3 docs/examples/mcp_verify.py <jwt> <publicKeyPemFile> <audience>

依赖：pip install PyJWT cryptography
强制算法只允许 ES256（避免算法混淆），校验 issuer=eap-gateway 与 audience。
"""
import json
import sys
from pathlib import Path

import jwt  # PyJWT


def main() -> int:
    if len(sys.argv) != 4:
        print("用法: python3 docs/examples/mcp_verify.py <jwt> <publicKeyPemFile> <audience>", file=sys.stderr)
        return 2
    token, public_key_file, audience = sys.argv[1:4]
    try:
        public_key = Path(public_key_file).read_text(encoding="utf-8")
        payload = jwt.decode(
            token,
            public_key,
            algorithms=["ES256"],
            audience=audience,
            issuer="eap-gateway",
        )
        print(json.dumps({
            "ok": True,
            "sub": payload.get("sub"),
            "tenant_id": payload.get("tenant_id"),
            "role": payload.get("role"),
        }, ensure_ascii=False))
        return 0
    except Exception as exc:  # noqa: BLE001 - 示例只关心成功/失败
        print(f"验签失败：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
