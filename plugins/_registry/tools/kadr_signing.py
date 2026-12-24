"""KADR registry signing canonicalization (shared by sign_index.py and verify_index.py).

Crypto: Ed25519 via `cryptography` (>= 41). Nothing here touches the network.
Interoperability with `minisign -S` (NOT wire-compatible, only the same Ed25519 primitive):
  * minisign signs the raw bytes of a file and prepends a 2-byte algorithm prefix
    ("Ed" = legacy Ed25519 or "ED" = prehashed Ed25519) plus a 8-byte key id;
    the base64 body is the 64-byte signature.
  * KADR signs a canonical JSON document (RFC 8785-like subset: UTF-8, no whitespace,
    keys sorted by Unicode code point, no HTML escaping, floats rejected) with a domain
    separation prefix and stores the raw 64-byte Ed25519 signature in base64.
    key_id lives inside the signed payload as signature.key_id (and is also pinned in the
    keyring), so a key-id swap invalidates the signature.
A minisign tool can verify the primitive only after the caller strips the domain prefix
and re-encodes the signature with the "Ed" prefix and the binary key id; the CLI provided
here is the normative verifier for KADR.

Domain strings (exact bytes):
  index      -> b"KADR-REGISTRY-INDEX-V1\n"
  revocation -> b"KADR-REVOCATION-V1\n"
  package    -> b"KADR-PACKAGE-V1\n" + sha256(zip).hexdigest().encode("ascii") + b"\n"
                + sha256(kadr.plugin.json).hexdigest().encode("ascii")
"""
from __future__ import annotations

import base64
import hashlib
import json
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

DOMAIN_INDEX = b"KADR-REGISTRY-INDEX-V1\n"
DOMAIN_REVOCATION = b"KADR-REVOCATION-V1\n"
DOMAIN_PACKAGE = b"KADR-PACKAGE-V1\n"

# Tolerated skew for clock comparisons (seconds).
CLOCK_SKEW_SEC = 300


class CanonicalizationError(ValueError):
    pass


def _reject_floats(_value: str) -> Any:
    raise CanonicalizationError("floating-point numbers are not allowed in signed KADR documents")


def canonical_json(doc: Any) -> bytes:
    """Canonical UTF-8 bytes of a JSON value (sorted keys, compact, no ASCII escaping)."""
    if not isinstance(doc, (dict, list, str, int, float, bool)) and doc is not None:
        raise CanonicalizationError(f"unsupported JSON type: {type(doc)!r}")
    try:
        text = json.dumps(
            doc,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
            allow_nan=False,
            default=_reject_floats,
        )
    except (TypeError, ValueError) as exc:
        raise CanonicalizationError(str(exc)) from exc
    # json.dumps already rejects NaN/Infinity with allow_nan=False.
    return text.rstrip("\n").encode("utf-8")


def unsigned_body(doc: dict[str, Any]) -> dict[str, Any]:
    """Copy of a signed document without the top-level `signature` member."""
    if not isinstance(doc, dict):
        raise CanonicalizationError("signed document must be a JSON object")
    body = {k: v for k, v in doc.items() if k != "signature"}
    return body


def signing_payload(kind: str, doc: dict[str, Any]) -> bytes:
    if kind == "index":
        domain = DOMAIN_INDEX
    elif kind == "revocation":
        domain = DOMAIN_REVOCATION
    else:
        raise CanonicalizationError(f"unknown document kind: {kind!r}")
    return domain + canonical_json(unsigned_body(doc))


def package_payload(zip_sha256_hex: str, manifest_sha256_hex: str) -> bytes:
    return (
        DOMAIN_PACKAGE
        + zip_sha256_hex.lower().encode("ascii")
        + b"\n"
        + manifest_sha256_hex.lower().encode("ascii")
    )


def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"), validate=True)


def sign_document(kind: str, doc: dict[str, Any], private_key_b64: str, key_id: str) -> dict[str, Any]:
    """Return a copy of doc with signature {algo, key_id, value} filled in."""
    raw_key = b64d(private_key_b64)
    if len(raw_key) != 32:
        raise CanonicalizationError("Ed25519 private key must be 32 bytes (base64)")
    sk = Ed25519PrivateKey.from_private_bytes(raw_key)
    signed = json.loads(json.dumps(doc, ensure_ascii=False))
    signed["signature"] = {"algo": "ed25519", "key_id": key_id, "value": ""}
    # The payload never includes signature; the placeholder only keeps shape stable.
    sig = sk.sign(signing_payload(kind, signed))
    signed["signature"]["value"] = b64e(sig)
    return signed


def verify_document(kind: str, doc: dict[str, Any], public_key_b64: str) -> tuple[bool, str]:
    sig = doc.get("signature") if isinstance(doc, dict) else None
    if not isinstance(sig, dict):
        return False, "missing_signature"
    if sig.get("algo") != "ed25519":
        return False, "unsupported_algo"
    if not key_id_valid(sig.get("key_id")):
        return False, "bad_signature_shape"
    value = sig.get("value")
    if not isinstance(value, str) or len(value) != 88:
        return False, "bad_signature_shape"
    try:
        sig_bytes = b64d(value)
    except Exception:
        return False, "bad_signature_shape"
    if len(sig_bytes) != 64:
        return False, "bad_signature_shape"
    try:
        pk = Ed25519PublicKey.from_public_bytes(b64d(public_key_b64))
    except Exception:
        return False, "bad_public_key"
    try:
        payload = signing_payload(kind, doc)
    except CanonicalizationError:
        return False, "canonicalization_error"
    try:
        pk.verify(sig_bytes, payload)
    except InvalidSignature:
        return False, "invalid_signature"
    return True, "ok"


def key_id_valid(value: Any) -> bool:
    if not isinstance(value, str) or not (3 <= len(value) <= 64):
        return False
    allowed = set("abcdefghijklmnopqrstuvwxyz0123456789._-")
    return value[0].isalnum() and all(c in allowed for c in value)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
