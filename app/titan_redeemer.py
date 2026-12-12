import base64
import hashlib
import json
import os
import struct
import sys
import threading
import time
import uuid
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
import gzip
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

import tkinter as tk
from tkinter import ttk

# ---- constants ---------------------------------------------------------------

CLIENT_ID = "00000000497C1B94"
SCOPE = "service::user.auth.xboxlive.com::MBI_SSL"
DEFAULT_TITLE_ID = "83156"
VEX = "https://vex.minecraftservices.com"

XBOX_RP = "http://xboxlive.com"
PLAYFAB_RP = "http://playfab.xboxlive.com/"
MC_RP = "rp://api.minecraftservices.com/"
XSTS_RPS = [XBOX_RP, PLAYFAB_RP, MC_RP]

UA = "Dungeons/UE5-CL-0 (http-eventloop) WinGDK/10.0.26300.1.256.64bit"
CLIENT_HEADERS = {
    "User-Agent": UA,
    "X-Client-Version": "1.2.2.0",
    "X-Client-Build-Number": "53772314",
    "X-Client-Protocol-Version": "12",
}

APP_NAME = "TitanRedeemer5000"


def cache_path() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home())
    d = Path(base) / APP_NAME
    d.mkdir(parents=True, exist_ok=True)
    return d / "msa-cache.json"


def read_cache() -> dict:
    try:
        return json.loads(cache_path().read_text(encoding="utf-8"))
    except Exception:
        return {}


def write_cache(obj: dict) -> None:
    try:
        cache_path().write_text(json.dumps(obj), encoding="utf-8")
    except Exception:
        pass


def clear_cache() -> None:
    try:
        cache_path().unlink()
    except Exception:
        pass


def format_code(text: str) -> str:
    import re

    raw = re.sub(r"[^A-Za-z0-9]", "", (text or "")).upper()
    if not raw:
        return ""
    return "-".join(raw[i:i + 4] for i in range(0, len(raw), 4))


# ---- http helpers ------------------------------------------------------------

def _read_body(resp):
    raw = resp.read()
    enc = (resp.headers.get("Content-Encoding") or "").lower()
    if "gzip" in enc:
        try:
            raw = gzip.decompress(raw)
        except Exception:
            pass
    return raw.decode("utf-8", errors="replace")


def _post(url: str, *, form=None, body=None, headers=None, timeout=30):
    h = dict(headers or {})
    data = None
    if form is not None:
        data = urlencode(form).encode()
        h.setdefault("Content-Type", "application/x-www-form-urlencoded")
        h.setdefault("Accept", "application/json")
    elif body is not None:
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
        h.setdefault("Accept", "application/json")
    req = Request(url, data=data, headers=h, method="POST")
    try:
        with urlopen(req, timeout=timeout) as resp:
            text = _read_body(resp)
            try:
                j = json.loads(text)
            except Exception:
                j = None
            return resp.status, dict(resp.headers), j, text
    except HTTPError as e:
        text = _read_body(e)
        try:
            j = json.loads(text)
        except Exception:
            j = None
        return e.code, dict(e.headers), j, text


# ---- MSA ---------------------------------------------------------------------

def start_device_code():
    status, _, j, text = _post(
        "https://login.live.com/oauth20_connect.srf",
        form={"client_id": CLIENT_ID, "scope": SCOPE, "response_type": "device_code"},
    )
    if not j or not j.get("device_code"):
        raise RuntimeError("Microsoft sign-in could not be started: " + text[:200])
    return j


def poll_device_code(started, should_stop, status_cb):
    deadline = time.time() + int(started.get("expires_in") or 900)
    interval = max(1, int(started.get("interval") or 5))
    while time.time() < deadline:
        if should_stop():
            raise RuntimeError("Cancelled.")
        for _ in range(interval):
            if should_stop():
                raise RuntimeError("Cancelled.")
            time.sleep(1)
        try:
            status, _, j, text = _post(
                "https://login.live.com/oauth20_token.srf",
                form={
                    "client_id": CLIENT_ID,
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                    "device_code": started["device_code"],
                },
            )
        except (URLError, TimeoutError, OSError):
            status_cb("Network hiccup, retrying...")
            continue
        if j and j.get("access_token"):
            return j
        err = (j or {}).get("error")
        if err == "authorization_pending":
            continue
        if err == "slow_down":
            interval += 5
            continue
        if err in ("expired_token",):
            raise TimeoutError("expired_token")
        if err == "authorization_declined":
            raise RuntimeError("Sign-in was declined.")
        if err:
            raise RuntimeError("Microsoft sign-in error: " + err + " " + ((j or {}).get("error_description") or ""))
    raise TimeoutError("expired_token")


def get_msa(should_stop, status_cb, code_cb):
    cache = read_cache()
    refresh = cache.get("refresh")
    if refresh:
        status_cb("Restoring Microsoft sign-in...")
        _, _, j, _ = _post(
            "https://login.live.com/oauth20_token.srf",
            form={
                "client_id": CLIENT_ID,
                "grant_type": "refresh_token",
                "refresh_token": refresh,
                "scope": SCOPE,
            },
        )
        if j and j.get("access_token"):
            write_cache({"refresh": j.get("refresh_token") or refresh})
            return j
        status_cb("Saved sign-in expired. A new sign-in is needed.")

    for attempt in range(8):
        if should_stop():
            raise RuntimeError("Cancelled.")
        started = start_device_code()
        url = started.get("verification_uri") or "https://www.microsoft.com/link"
        code = started.get("user_code") or ""
        code_cb(url, code)
        if attempt == 0:
            try:
                webbrowser.open(url)
            except Exception:
                pass
        try:
            msa = poll_device_code(started, should_stop, status_cb)
            write_cache({"refresh": msa.get("refresh_token") or ""})
            return msa
        except TimeoutError:
            status_cb("Code expired. Requesting a new code...")
            continue
    raise RuntimeError("Sign-in did not complete.")


# ---- Xbox / PlayFab / VEX ----------------------------------------------------

def rps_ticket(access: str) -> str:
    if access.startswith("t=") or access.startswith("d="):
        return access
    if access.startswith("eyJ"):
        return "d=" + access
    return "t=" + access


def xbox_user(msa_access: str) -> str:
    _, _, j, text = _post(
        "https://user.auth.xboxlive.com/user/authenticate",
        body={
            "Properties": {
                "AuthMethod": "RPS",
                "SiteName": "user.auth.xboxlive.com",
                "RpsTicket": rps_ticket(msa_access),
            },
            "RelyingParty": "http://auth.xboxlive.com",
            "TokenType": "JWT",
        },
    )
    if not j or not j.get("Token"):
        raise RuntimeError("Xbox sign-in failed: " + text[:250])
    return j["Token"]


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def make_device_token() -> str | None:
    try:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives.asymmetric.utils import (
            Prehashed,
            decode_dss_signature,
        )

        key = ec.generate_private_key(ec.SECP256R1())
        point = key.public_key().public_numbers()
        proof = {
            "use": "sig",
            "alg": "ES256",
            "kty": "EC",
            "crv": "P-256",
            "x": _b64url(point.x.to_bytes(32, "big")),
            "y": _b64url(point.y.to_bytes(32, "big")),
        }
        body = json.dumps(
            {
                "RelyingParty": "http://auth.xboxlive.com",
                "TokenType": "JWT",
                "Properties": {
                    "AuthMethod": "ProofOfPossession",
                    "Id": "{" + str(uuid.uuid4()) + "}",
                    "DeviceType": "Win32",
                    "SerialNumber": "{" + str(uuid.uuid4()) + "}",
                    "Version": "10.0.19041",
                    "ProofKey": proof,
                },
            }
        ).encode()

        version = struct.pack("!I", 1)
        epoch = datetime(1601, 1, 1, tzinfo=timezone.utc)
        filetime = int((datetime.now(timezone.utc) - epoch).total_seconds() * 10_000_000)
        stamp = struct.pack("!Q", filetime)
        signed = (
            version
            + b"\x00"
            + stamp
            + b"\x00"
            + b"POST"
            + b"\x00"
            + b"/device/authenticate"
            + b"\x00"
            + b"\x00"
            + body[:8192]
            + b"\x00"
        )
        raw = key.sign(hashlib.sha256(signed).digest(), ec.ECDSA(Prehashed(hashes.SHA256())))
        r, s = decode_dss_signature(raw)
        signature = base64.b64encode(
            version + stamp + r.to_bytes(32, "big") + s.to_bytes(32, "big")
        ).decode()

        status, _, j, _ = _post(
            "https://device.auth.xboxlive.com/device/authenticate",
            body=json.loads(body.decode()),
            headers={
                "x-xbl-contract-version": "1",
                "Signature": signature,
            },
        )
        if j and j.get("Token"):
            return j["Token"]
    except Exception:
        return None
    return None


def xsts(user_token: str, relying_party: str, device_token: str | None):
    properties = {"SandboxId": "RETAIL", "UserTokens": [user_token]}
    if device_token:
        properties["DeviceToken"] = device_token
    _, _, j, text = _post(
        "https://xsts.auth.xboxlive.com/xsts/authorize",
        body={"Properties": properties, "RelyingParty": relying_party, "TokenType": "JWT"},
    )
    if not j or not j.get("Token"):
        return None, text
    return j, None


def auth_header(doc: dict) -> str:
    claim = doc["DisplayClaims"]["xui"][0]
    return "XBL3.0 x=" + claim["uhs"] + ";" + doc["Token"]


def playfab_login(xbox_header: str, title_id: str) -> dict:
    _, _, j, text = _post(
        "https://" + title_id.lower() + ".playfabapi.com/Client/LoginWithXbox",
        body={
            "CreateAccount": True,
            "TitleId": title_id,
            "XboxToken": xbox_header,
            "InfoRequestParameters": {
                "GetCharacterInventories": False,
                "GetCharacterList": False,
                "GetPlayerProfile": True,
                "GetPlayerStatistics": False,
                "GetTitleData": False,
                "GetUserAccountInfo": True,
                "GetUserData": False,
                "GetUserInventory": False,
                "GetUserReadOnlyData": False,
            },
        },
    )
    data = (j or {}).get("data") or {}
    if not data.get("PlayFabId"):
        raise RuntimeError("PlayFab login failed: " + text[:300])
    return data


def extract_jwt(text: str):
    if not text:
        return None
    # look for JWT
    import re

    m = re.search(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", text)
    return m.group(0) if m else None


def extract_session_token(headers: dict, j, text: str):
    # cookies
    cookies = []
    # urllib folds headers; Set-Cookie may be single. also check common variants.
    for k, v in headers.items():
        if k.lower() == "set-cookie":
            # may be comma-joined in some cases; but cookies usually not safe to split.
            # handle simple case
            part = v.split(";", 1)[0]
            if "=" in part:
                cookies.append(part.strip())

    bearer = None
    if isinstance(j, dict):
        def walk(v, depth=0):
            if depth > 6 or v is None:
                return None
            if isinstance(v, str):
                tok = extract_jwt(v)
                return tok
            if isinstance(v, list):
                for item in v:
                    r = walk(item, depth + 1)
                    if r:
                        return r
            if isinstance(v, dict):
                for item in v.values():
                    r = walk(item, depth + 1)
                    if r:
                        return r
            return None
        bearer = walk(j)
    if not bearer:
        bearer = extract_jwt(text or "")
    if not bearer:
        for k, v in headers.items():
            if k.lower() == "set-cookie":
                continue
            tok = extract_jwt(str(v))
            if tok:
                bearer = tok
                break
    return bearer, cookies


def vex_login(platform_token: str, playfab_token: str, platform_name: str):
    status, headers, j, text = _post(
        VEX + "/login/playfab",
        body={
            "platformToken": platform_token,
            "platform": "PC_LAUNCHER",
            "playfabToken": playfab_token,
            "platformName": platform_name,
        },
        headers=dict(CLIENT_HEADERS),
    )
    bearer, cookies = extract_session_token(headers, j, text)
    ok = 200 <= status < 400 and (bearer or cookies)
    return ok, status, bearer, cookies, text


def claim_code(session_token: str | None, cookies: list[str], code: str):
    headers = {
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip",
        **CLIENT_HEADERS,
    }
    if session_token:
        headers["Authorization"] = "Bearer " + session_token
    if cookies:
        headers["Cookie"] = "; ".join(cookies)
    status, _, j, text = _post(
        VEX + "/spicewood/codes/claim",
        body={"redeemCode": {"code": code}},
        headers=headers,
    )
    return status, j, text


# ---- orchestration -----------------------------------------------------------

def redeem_flow(code: str, should_stop, status_cb, code_cb, log_cb):
    title_id = DEFAULT_TITLE_ID
    code = format_code(code)
    if not code:
        raise RuntimeError("Enter a code to redeem.")

    status_cb("Signing in to Microsoft...")
    log_cb("Starting sign-in.")
    msa = get_msa(should_stop, status_cb, code_cb)
    log_cb("Microsoft sign-in complete.")

    status_cb("Authenticating with Xbox Live...")
    user_token = xbox_user(msa["access_token"])
    dev = make_device_token()
    docs = {}
    for rp in XSTS_RPS:
        doc, err = xsts(user_token, rp, dev)
        if doc:
            docs[rp] = doc
        else:
            log_cb(f"XSTS for {rp} was not available.")
    xbox_doc = docs.get(XBOX_RP)
    if not xbox_doc:
        raise RuntimeError("Xbox Live authentication failed. Make sure this account has an Xbox profile.")
    claim = xbox_doc["DisplayClaims"]["xui"][0]
    gamertag = claim.get("gtg") or "Player"
    xuid = claim.get("xid") or ""
    log_cb(f"Signed in as {gamertag} (xuid {xuid}).")

    status_cb("Connecting to PlayFab...")
    pf_doc = docs.get(PLAYFAB_RP) or xbox_doc
    pf = playfab_login(auth_header(pf_doc), title_id)
    playfab_id = pf.get("PlayFabId") or ""
    ticket = pf.get("SessionTicket") or ""
    entity_token = ((pf.get("EntityToken") or {}).get("EntityToken")) or ""
    if not ticket:
        raise RuntimeError("PlayFab login did not return a session ticket.")
    log_cb(f"PlayFab account: {playfab_id}")

    status_cb("Requesting redeem session...")
    platform_names = []
    for name in [gamertag, ((pf.get("PlayerProfile") or {}).get("DisplayName"))]:
        if name and name not in platform_names:
            platform_names.append(name)

    candidates = []
    for name in platform_names:
        for rp in [MC_RP, PLAYFAB_RP, XBOX_RP]:
            doc = docs.get(rp)
            if not doc:
                continue
            pt = auth_header(doc)
            candidates.append((rp, name, "ticket", ticket))
            if entity_token:
                candidates.append((rp, name, "entity", entity_token))

    chosen = None
    for rp, name, kind, tok in candidates:
        ok, status, bearer, cookies, text = vex_login(auth_header(docs[rp]), tok, name)
        if ok:
            chosen = (bearer, cookies, rp, kind)
            log_cb(f"Redeem session accepted ({kind}).")
            break
        else:
            # keep quiet unless it's the last; log summary
            pass

    if not chosen:
        raise RuntimeError("The redeem service rejected the sign-in. Try again, or sign in with an account that owns Minecraft Dungeons II.")

    bearer, cookies, rp, kind = chosen
    status_cb("Redeeming code...")
    log_cb(f"Submitting code {code}...")
    status_code, j, text = claim_code(bearer, cookies, code)

    if status_code == 200:
        entitlements = []
        if isinstance(j, dict):
            entitlements = j.get("entitlements") or []
        return {
            "ok": True,
            "status": status_code,
            "message": "Code redeemed successfully.",
            "entitlements": entitlements,
            "gamertag": gamertag,
            "raw": text,
        }
    if status_code == 409:
        msg = ""
        if isinstance(j, dict):
            msg = j.get("errorMessage") or j.get("error") or ""
        return {
            "ok": False,
            "already": True,
            "status": status_code,
            "message": msg or "This code has already been redeemed.",
            "entitlements": [],
            "gamertag": gamertag,
            "raw": text,
        }
    if status_code == 401:
        raise RuntimeError("The redeem service did not accept the session. Please try again.")
    # other
    msg = ""
    if isinstance(j, dict):
        msg = j.get("errorMessage") or j.get("error") or ""
    raise RuntimeError(msg or f"Redeem failed (HTTP {status_code}).")


# ---- UI ----------------------------------------------------------------------

class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Titan Redeemer 5000")
        self.geometry("720x560")
        self.minsize(640, 500)
        self.configure(bg="#F6F6F4")
        self._busy = False
        self._cancel = False

        self._build_style()
        self._build_ui()

    def _build_style(self):
        style = ttk.Style(self)
        try:
            style.theme_use("clam")
        except Exception:
            pass
        bg = "#F6F6F4"
        fg = "#1C1C1C"
        muted = "#5A5A58"
        border = "#D6D6D2"
        entry_bg = "#FFFFFF"
        style.configure(".", background=bg, foreground=fg, font=("Segoe UI", 10))
        style.configure("TFrame", background=bg)
        style.configure("Card.TFrame", background="#FFFFFF")
        style.configure("TLabel", background=bg, foreground=fg, font=("Segoe UI", 10))
        style.configure("Muted.TLabel", background=bg, foreground=muted, font=("Segoe UI", 9))
        style.configure("Title.TLabel", background=bg, foreground=fg, font=("Segoe UI Semibold", 20))
        style.configure("Sub.TLabel", background=bg, foreground=muted, font=("Segoe UI", 10))
        style.configure("Card.TLabel", background="#FFFFFF", foreground=fg, font=("Segoe UI", 10))
        style.configure("CardMuted.TLabel", background="#FFFFFF", foreground=muted, font=("Segoe UI", 9))
        style.configure("TEntry", fieldbackground=entry_bg, bordercolor=border, lightcolor=border, darkcolor=border)
        style.configure(
            "Action.TButton",
            font=("Segoe UI Semibold", 10),
            padding=(16, 10),
            background="#1C1C1C",
            foreground="#FFFFFF",
            bordercolor="#1C1C1C",
            focuscolor="#1C1C1C",
        )
        style.map(
            "Action.TButton",
            background=[("active", "#3A3A3A"), ("disabled", "#B8B8B5")],
            foreground=[("disabled", "#F0F0EE")],
            bordercolor=[("active", "#3A3A3A"), ("disabled", "#B8B8B5")],
        )
        style.configure(
            "Secondary.TButton",
            font=("Segoe UI", 9),
            padding=(10, 6),
            background=bg,
            foreground=muted,
            bordercolor=bg,
        )
        style.map(
            "Secondary.TButton",
            background=[("active", "#ECECEA")],
            foreground=[("active", "#1C1C1C")],
        )

    def _build_ui(self):
        outer = ttk.Frame(self, padding=28)
        outer.pack(fill="both", expand=True)

        ttk.Label(outer, text="Titan Redeemer 5000", style="Title.TLabel").pack(anchor="w")
        ttk.Label(
            outer,
            text="Redeem Minecraft Dungeons II cape codes on a Microsoft account.",
            style="Sub.TLabel",
        ).pack(anchor="w", pady=(6, 24))

        card = tk.Frame(outer, bg="#FFFFFF", highlightbackground="#D6D6D2", highlightthickness=1, bd=0)
        card.pack(fill="x")
        inner = tk.Frame(card, bg="#FFFFFF", padx=20, pady=20)
        inner.pack(fill="x")

        tk.Label(inner, text="Cape code", bg="#FFFFFF", fg="#1C1C1C", font=("Segoe UI", 9)).pack(anchor="w")
        self.code_var = tk.StringVar(value="ALWA-YSFR-OSTY")
        self.code_entry = tk.Entry(
            inner,
            textvariable=self.code_var,
            font=("Segoe UI", 11),
            relief="solid",
            bd=1,
            highlightthickness=0,
            bg="#FFFFFF",
            fg="#1C1C1C",
            insertbackground="#1C1C1C",
        )
        self.code_entry.pack(fill="x", pady=(6, 0), ipady=8)
        self.code_entry.bind("<KeyRelease>", self._on_code_typed)
        self.code_entry.bind("<FocusOut>", self._on_code_typed)

        self.signin_box = tk.Frame(inner, bg="#FFFFFF")
        self.signin_box.pack(fill="x", pady=(16, 0))
        tk.Label(self.signin_box, text="Sign-in", bg="#FFFFFF", fg="#1C1C1C", font=("Segoe UI", 9)).pack(anchor="w")
        self.signin_info = tk.Label(
            self.signin_box,
            text="When you click Redeem, a Microsoft sign-in code will appear here.",
            bg="#FFFFFF",
            fg="#5A5A58",
            font=("Segoe UI", 9),
            justify="left",
            wraplength=620,
        )
        self.signin_info.pack(anchor="w", pady=(4, 0))
        self.code_display = tk.Label(
            self.signin_box,
            text="",
            bg="#FFFFFF",
            fg="#1C1C1C",
            font=("Consolas", 18, "bold"),
        )
        self.code_display.pack(anchor="w", pady=(6, 0))
        self.copy_btn = tk.Button(
            self.signin_box,
            text="Copy",
            command=self._copy_code,
            bg="#FFFFFF",
            fg="#1C1C1C",
            font=("Segoe UI", 9),
            relief="flat",
            bd=0,
            padx=4,
            pady=2,
        )
        self.copy_btn.pack(anchor="w", pady=(4, 0))
        self.link_label = tk.Label(
            self.signin_box,
            text="",
            bg="#FFFFFF",
            fg="#1C1C1C",
            font=("Segoe UI", 9, "underline"),
            cursor="hand2",
        )
        self.link_label.pack(anchor="w")
        self.link_label.bind("<Button-1>", self._open_link)

        actions = tk.Frame(inner, bg="#FFFFFF")
        actions.pack(fill="x", pady=(20, 0))
        self.redeem_btn = ttk.Button(actions, text="Redeem", style="Action.TButton", command=self._on_redeem)
        self.redeem_btn.pack(side="left")
        self.signout_btn = ttk.Button(actions, text="Sign out", style="Secondary.TButton", command=self._on_signout)
        self.signout_btn.pack(side="left", padx=(8, 0))

        self.status_var = tk.StringVar(value="Ready.")
        ttk.Label(outer, textvariable=self.status_var, style="Muted.TLabel").pack(anchor="w", pady=(16, 8))

        log_frame = tk.Frame(outer, bg="#FFFFFF", highlightbackground="#D6D6D2", highlightthickness=1, bd=0)
        log_frame.pack(fill="both", expand=True)
        self.log = tk.Text(
            log_frame,
            wrap="word",
            height=10,
            relief="flat",
            bd=0,
            padx=12,
            pady=12,
            font=("Consolas", 9),
            bg="#FFFFFF",
            fg="#2A2A2A",
            insertbackground="#2A2A2A",
            state="disabled",
        )
        self.log.pack(fill="both", expand=True)

        footer = tk.Frame(outer, bg="#F6F6F4")
        footer.pack(fill="x", pady=(12, 0))
        tk.Label(
            footer,
            text="Sign-in opens in your browser. Your sign-in is saved on this PC until you sign out.",
            bg="#F6F6F4",
            fg="#6A6A68",
            font=("Segoe UI", 9),
        ).pack(anchor="w")

        self._link_url = ""

    def _open_link(self, _event=None):
        if self._link_url:
            try:
                webbrowser.open(self._link_url)
            except Exception:
                pass

    def _format_code(self, text: str) -> str:
        return format_code(text)

    def _on_code_typed(self, _event=None):
        def do():
            text = self.code_var.get()
            formatted = self._format_code(text)
            if formatted and formatted != text:
                self.code_var.set(formatted)
                self.code_entry.delete(0, "end")
                self.code_entry.insert(0, formatted)
        self.after(0, do)

    def _copy_code(self):
        code = self.code_display.cget("text")
        if code:
            try:
                self.clipboard_clear()
                self.clipboard_append(code)
                self.update()
                self._status("Code copied to clipboard.")
            except Exception:
                pass

    def _set_busy(self, busy: bool):
        self._busy = busy
        self.redeem_btn.configure(state=("disabled" if busy else "normal"))
        self.code_entry.configure(state=("disabled" if busy else "normal"))

    def _log(self, msg: str):
        def do():
            self.log.configure(state="normal")
            self.log.insert("end", msg + "\n")
            self.log.see("end")
            self.log.configure(state="disabled")
        self.after(0, do)

    def _status(self, msg: str):
        self.after(0, lambda: self.status_var.set(msg))

    def _show_code(self, url: str, code: str):
        def do():
            self._link_url = url
            self.signin_info.configure(text="Open this link in your browser and enter the code. Sign in with the Microsoft account you want to redeem on.")
            self.code_display.configure(text=code)
            self.link_label.configure(text=url)
        self.after(0, do)

    def _clear_code(self):
        def do():
            self._link_url = ""
            self.code_display.configure(text="")
            self.link_label.configure(text="")
            self.signin_info.configure(text="When you click Redeem, a Microsoft sign-in code will appear here.")
        self.after(0, do)

    def _on_signout(self):
        if self._busy:
            return
        clear_cache()
        self._clear_code()
        self._status("Signed out.")
        self._log("Saved sign-in removed from this PC.")

    def _on_redeem(self):
        if self._busy:
            return
        code = self._format_code(self.code_var.get().strip())
        if not code:
            self._status("Enter a code first.")
            return
        self._set_busy(True)
        self._status("Working...")
        self._log("")
        self._log(f"Code: {code}")
        t = threading.Thread(target=self._run, args=(code,), daemon=True)
        t.start()

    def _run(self, code: str):
        try:
            result = redeem_flow(
                code=code,
                should_stop=lambda: False,
                status_cb=self._status,
                code_cb=self._show_code,
                log_cb=self._log,
            )
            def done():
                self._set_busy(False)
                self._clear_code()
                if result.get("ok"):
                    ent = ", ".join(result.get("entitlements") or []) or "entitlement granted"
                    self._status("Redeemed successfully.")
                    self._log(f"Account: {result.get('gamertag')}")
                    self._log(f"Granted: {ent}")
                    self._log("Done.")
                elif result.get("already"):
                    self._status("This code was already redeemed.")
                    self._log(result.get("message") or "Already redeemed.")
                else:
                    self._status("Finished.")
                    self._log(result.get("message") or "Finished.")
            self.after(0, done)
        except Exception as e:
            msg = str(e).strip() or "Something went wrong."
            def fail():
                self._set_busy(False)
                self._status("Could not redeem the code.")
                self._log(f"Error: {msg}")
            self.after(0, fail)


def main():
    app = App()
    app.mainloop()


if __name__ == "__main__":
    main()

