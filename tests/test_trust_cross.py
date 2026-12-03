#!/usr/bin/env python3
"""Cross-language differential test for the BLNQ trust layer.

The entire attestation design rests on one promise: the canonical JSON produced
by api/lib/attest.js (Node) and blnq-cli.py (Python) is byte-identical, so a
signature made on one side verifies on the other. This test proves that promise
rather than assuming it, and also checks that each side independently rejects
what it should reject.

Run:  python3 tests/test_trust_cross.py
"""
from __future__ import annotations

import base64
import importlib.util
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HELPER = Path(__file__).resolve().parent / "trust_node_helper.js"

_spec = importlib.util.spec_from_file_location("blnq_cli", ROOT / "blnq-cli.py")
cli = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cli)

PASS = FAIL = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  \033[32mPASS\033[0m  {name}")
    else:
        FAIL += 1
        print(f"  \033[31mFAIL\033[0m  {name}  {detail}")


def node(cmd: str, payload) -> dict:
    p = subprocess.run(
        ["node", str(HELPER), cmd],
        input=json.dumps(payload).encode(),
        capture_output=True, timeout=120,
    )
    if p.returncode != 0:
        raise RuntimeError(f"node helper failed: {p.stderr.decode()[:400]}")
    return json.loads(p.stdout.decode())


# Objects chosen to attack the canonicalizer: nested keys out of insertion
# order, unicode outside the BMP, empty containers, booleans, nulls, negative
# and boundary integers.
CASES = [
    {"v": 1, "kind": "source.review", "subject": "a" * 64, "issuer": "pri_" + "b" * 32,
     "issued_at": 1794870000, "nonce": "cafebabe", "body": {"verdict": "safe"}},
    {"z": 1, "a": 2, "m": 3, "B": 4, "_": 5, "0": 6},
    {"nested": {"yy": {"qq": 1, "aa": 2}, "bb": [{"z": 1, "a": 2}, None, True, False]}},
    {"unicode": "héllo 🐝 𠀀𠀁", "escaped": 'quote " backslash \\ newline \n tab \t'},
    {"empty_obj": {}, "empty_list": [], "empty_str": "", "null": None},
    {"neg": -42, "zero": 0, "big": 9007199254740991, "min": -9007199254740991},
    {"a": 1, "b": [1, [2, [3, [4, {"deep": "yes"}]]]]},
    {"emoji_key_ish": {"🐝": "honey", "Ω": "omega", "中": "chinese"}},
]


def main() -> int:
    print("\n== 1. canonical JSON byte-for-byte (Node vs Python) ==")
    for i, case in enumerate(CASES):
        try:
            py_bytes = cli._canonical_json(case).encode("utf-8").hex()
        except Exception as e:
            check(f"case {i} python canonicalizes", False, str(e))
            continue
        r = node("canon", case)
        check(f"case {i} python canonicalizes", True)
        check(
            f"case {i} node/python identical",
            r.get("ok") and r["bytes"] == py_bytes,
            f"\n       py={py_bytes[:120]}\n       node={str(r.get('bytes'))[:120]}",
        )

    print("\n== 2. python rejects non-canonicalizable input ==")
    for name, bad in [("float", {"a": 1.5}), ("huge int", {"a": 2 ** 60})]:
        try:
            cli._canonical_json(bad)
            check(f"python rejects {name}", False, "did not raise")
        except (ValueError, OverflowError):
            check(f"python rejects {name}", True)
    r = node("canon", {"a": 1.5})
    check("node rejects float", not r.get("ok"), str(r))

    print("\n== 3. cross-sign: python signs -> node verifies ==")
    for i, case in enumerate(CASES[:4]):
        sk = secrets.token_bytes(32)
        pk = cli.ed25519_public_key(sk)
        env = cli.build_envelope(
            "source.review", "c" * 64, cli._principal_id(pk),
            {"verdict": "safe", "i": i}, issued_at=int(time.time()),
        )
        sig = cli.sign_envelope(env, sk)
        r = node("verify", {"pk": pk.hex(), "envelope": env, "sig": sig})
        check(f"case {i} python sig verifies on node", r.get("ok") is True, str(r))

    print("\n== 4. cross-sign: node signs -> python verifies ==")
    k = node("keygen", {})
    sk = bytes.fromhex(k["sk"])
    pk = bytes.fromhex(k["pk"])
    for i, case in enumerate(CASES[:4]):
        env = cli.build_envelope(
            "run.record", "d" * 64, k["principal"],
            {"exit_code": 0, "i": i}, issued_at=int(time.time()),
        )
        r = node("sign", {"sk": k["sk"], "envelope": env})
        check(f"case {i} node signs", r.get("ok") is True, str(r))
        ok, problems = cli.verify_envelope(env, r["sig"], pk)
        check(f"case {i} node sig verifies on python", ok, str(problems))
        # and Node must independently agree
        r2 = node("verify", {"pk": pk.hex(), "envelope": env, "sig": r["sig"]})
        check(f"case {i} node agrees with itself", r2.get("ok") is True, str(r2))

    print("\n== 5. issuer/key binding is enforced (both sides) ==")
    sk_a, pk_a = secrets.token_bytes(32), None
    pk_a = cli.ed25519_public_key(sk_a)
    sk_b = secrets.token_bytes(32)
    pk_b = cli.ed25519_public_key(sk_b)
    env = cli.build_envelope("source.review", "e" * 64, cli._principal_id(pk_a),
                             {"verdict": "safe"}, issued_at=int(time.time()))
    sig = cli.sign_envelope(env, sk_a)
    ok, problems = cli.verify_envelope(env, sig, pk_b)
    check("python: rejects sig presented under wrong key", not ok, str(problems))
    r = node("verify", {"pk": pk_b.hex(), "envelope": env, "sig": sig})
    check("node: rejects sig presented under wrong key", r.get("ok") is False, str(r))

    # Same signature, but issuer field rewritten to the attacker's own id —
    # the signature no longer covers the original bytes, so it must be rejected.
    # (The reason is signature mismatch rather than the derivation check, because
    # the rewritten id genuinely does derive from pk_b; either way it is refused.)
    forged = dict(env)
    forged["issuer"] = cli._principal_id(pk_b)
    ok, problems = cli.verify_envelope(forged, sig, pk_b)
    check("python: rejects forged issuer id", not ok, str(problems))
    r = node("verify", {"pk": pk_b.hex(), "envelope": forged, "sig": sig})
    check("node: rejects forged issuer id", r.get("ok") is False, str(r))

    print("\n== 6. tampered payload is rejected ==")
    env = cli.build_envelope("source.review", "f" * 64, cli._principal_id(pk_a),
                             {"verdict": "safe", "risk": 1}, issued_at=int(time.time()))
    sig = cli.sign_envelope(env, sk_a)
    tampered = json.loads(json.dumps(env))
    tampered["body"]["verdict"] = "unsafe"
    ok, _ = cli.verify_envelope(tampered, sig, pk_a)
    check("python: rejects tampered body", not ok)
    r = node("verify", {"pk": pk_a.hex(), "envelope": tampered, "sig": sig})
    check("node: rejects tampered body", r.get("ok") is False, str(r))

    print("\n== 7. raw ed25519 interop against the openssl oracle (25 random keys) ==")
    # openssl is RFC 8032 ground truth, so this replaces any test vector we might
    # misremember: python must produce signatures openssl independently accepts,
    # and must accept openssl's signatures over the same key/message.
    #
    # …but Apple ships LibreSSL under the name `openssl`, and LibreSSL cannot
    # read Ed25519 keys ("PKEY_SET_TYPE: unsupported algorithm", seen on macOS
    # 10.13.6). There the oracle is simply unavailable: the python<->node and
    # python<->python interop below still runs, and this cross-check reports
    # SKIP instead of failing a machine that merely has a different openssl.
    oracle = True
    try:
        _openssl_public_key(b"\x01" * 32)
    except Exception as e:
        oracle = False
        _why = (str(e).splitlines()[-1][:70] if str(e) else type(e).__name__)
        print(f"  SKIP  this openssl cannot read Ed25519 ({_why})")
        print("        -> Apple LibreSSL? RFC 8032 oracle unavailable on this machine")
    bad = 0
    for _ in range(25):
        sk = secrets.token_bytes(32)
        pk = cli.ed25519_public_key(sk)
        if oracle and pk != _openssl_public_key(sk):
            bad += 1
        msg = secrets.token_bytes(64)
        sig = cli.ed25519_sign(msg, sk)
        if not _verify_raw_node(pk, msg, sig):   # python sig -> node
            bad += 1
        if not cli.ed25519_verify(msg, sig, pk):  # python sig -> python
            bad += 1
        if oracle:
            osk, opk, osig = _openssl_sign(sk, msg)   # openssl sig -> python
            if opk != pk or not cli.ed25519_verify(msg, osig, opk):
                bad += 1
    if oracle:
        check("25/25 random keys interoperate with openssl both ways", bad == 0,
              f"{bad} failures")
    else:
        check("25/25 keys interoperate (python<->node, python<->python)",
              bad == 0, f"{bad} failures")

    print("\n== 8. python rejects garbage signatures ==")
    msg = b"hello"
    good_sig = cli.ed25519_sign(msg, sk_a)
    for name, s in [
        ("truncated", good_sig[:40]),
        ("extended", good_sig + b"\x00" * 4),
        ("all zeros", b"\x00" * 64),
        ("s >= L", good_sig[:32] + (b"\xff" * 32)),
    ]:
        check(f"python rejects {name}", not cli.ed25519_verify(msg, s, pk_a))

    print("\n== 9. principal ids are self-certifying and stable ==")
    r = node("keygen", {})
    pk = bytes.fromhex(r["pk"])
    check("node principal == python principal",
          r["principal"] == cli._principal_id(pk), f"{r['principal']} vs {cli._principal_id(pk)}")
    check("principal format", bool(__import__("re").fullmatch(r"hivv_[0-9a-f]{32}", r["principal"])))

    print("\n== 10. key persistence round-trip ==")
    tmp = Path("/tmp/opencode/blnq-keytest")
    old_cfg, old_state = cli.CONFIG_DIR, cli.STATE_DIR
    cli.CONFIG_DIR, cli.STATE_DIR = tmp, tmp / "state"
    try:
        priv1, pub1 = cli.load_or_create_key("requester")
        priv2, pub2 = cli.load_or_create_key("requester")
        check("reload returns same private key", priv1 == priv2)
        check("reload returns same public key", pub1 == pub2)
        check("key file is 0600", (oct((tmp / "keys" / "requester.key").stat().st_mode & 0o777)) == "0o600",
              oct((tmp / "keys" / "requester.key").stat().st_mode & 0o777))
        check("pub file matches derived", (tmp / "keys" / "requester.pub").read_text().strip() == pub1.hex())
    finally:
        cli.CONFIG_DIR, cli.STATE_DIR = old_cfg, old_state

    print(f"\n\033[1m{PASS} passed, {FAIL} failed\033[0m")
    return 1 if FAIL else 0


def _verify_raw_node(pk: bytes, msg: bytes, sig: bytes) -> bool:
    """Node-side raw message verification via the helper's 'verify' path.

    The helper verifies envelopes, so build a throwaway envelope whose canonical
    bytes we can't easily force to equal `msg`; instead shell out to a tiny
    inline node program so we test the raw primitive directly.
    """
    script = (
        "const c=require('crypto');"
        "const pre=Buffer.from('302a300506032b6570032100','hex');"
        "const key=c.createPublicKey({key:Buffer.concat([pre,Buffer.from(process.argv[1],'hex')]),format:'der',type:'spki'});"
        "process.stdout.write(String(c.verify(null,Buffer.from(process.argv[2],'hex'),key,Buffer.from(process.argv[3],'hex'))));"
    )
    p = subprocess.run(
        ["node", "-e", script, pk.hex(), msg.hex(), sig.hex()],
        capture_output=True, timeout=60,
    )
    return p.stdout.decode() == "true"


_PKCS8_ED25519_PREFIX = bytes.fromhex("302e020100300506032b657004220420")


def _pkcs8_for(sk: bytes) -> bytes:
    return _PKCS8_ED25519_PREFIX + sk


def _openssl_public_key(sk: bytes) -> bytes:
    """RFC 8032 ground truth for public-key derivation."""
    with tempfile.TemporaryDirectory() as td:
        key = Path(td) / "k.der"
        key.write_bytes(_pkcs8_for(sk))
        p = subprocess.run(
            ["openssl", "pkey", "-inform", "DER", "-in", str(key),
             "-pubout", "-outform", "DER"],
            capture_output=True, timeout=60,
        )
        if p.returncode != 0:
            raise RuntimeError(p.stderr.decode())
        return p.stdout[-32:]


def _openssl_sign(sk: bytes, msg: bytes) -> tuple[bytes, bytes, bytes]:
    """(sk, pk, sig) where sig is openssl's independent Ed25519 signature."""
    with tempfile.TemporaryDirectory() as td:
        key = Path(td) / "k.der"
        msgf = Path(td) / "m.bin"
        sigf = Path(td) / "s.bin"
        key.write_bytes(_pkcs8_for(sk))
        msgf.write_bytes(msg)
        p = subprocess.run(
            ["openssl", "pkeyutl", "-sign", "-inkey", str(key),
             "-rawin", "-in", str(msgf), "-out", str(sigf)],
            capture_output=True, timeout=60,
        )
        if p.returncode != 0:
            raise RuntimeError(p.stderr.decode())
        return sk, _openssl_public_key(sk), sigf.read_bytes()


if __name__ == "__main__":
    sys.exit(main())
