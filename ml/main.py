import json
import os
import re
import tempfile
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

import httpx
import joblib
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from preprocess import ML_DIR, clean_text
from train_sms import decide

MODELS_DIR = ML_DIR / "models"
EMAIL_VERSION = "email-v1.0"
SMS_VERSION = "sms-v1.0"
EMAIL_MAX_CHARS = 50000
SMS_MAX_CHARS = 5000
MAX_URLS_PER_REQUEST = 50
MAX_BATCH_SIZE = 50
MAX_REASONS = 4
ALLOWED_AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".webm", ".aac"}
MAX_AUDIO_BYTES = 15 * 1024 * 1024

artifacts: Dict[str, Any] = {}


def load_json(path):
    with open(path) as f:
        return json.load(f)


@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        artifacts["email_vectorizer"] = joblib.load(MODELS_DIR / f"{EMAIL_VERSION}_vectorizer.joblib")
        artifacts["email_model"] = joblib.load(MODELS_DIR / f"{EMAIL_VERSION}_model.joblib")
        artifacts["email_meta"] = load_json(MODELS_DIR / f"{EMAIL_VERSION}_meta.json")

        artifacts["sms_vectorizer"] = joblib.load(MODELS_DIR / f"{SMS_VERSION}_vectorizer.joblib")
        artifacts["sms_model"] = joblib.load(MODELS_DIR / f"{SMS_VERSION}_model.joblib")
        artifacts["sms_meta"] = load_json(MODELS_DIR / f"{SMS_VERSION}_meta.json")
    except FileNotFoundError as exc:
        raise RuntimeError(f"Missing required ML model artifact: {exc}") from exc

    assert list(artifacts["email_model"].classes_) == [0, 1], "Unexpected Email class mapping"
    assert list(artifacts["sms_model"].classes_) == [0, 1, 2], "Unexpected SMS class mapping"
    yield
    artifacts.clear()


app = FastAPI(title="AI Shield Omni-Channel ML Engine", version="4.2.0", lifespan=lifespan)

raw_origins = os.getenv("ALLOWED_ORIGINS", "*").strip()
ALLOWED_ORIGINS = ["*"] if raw_origins == "*" else [o.strip() for o in raw_origins.split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ----------------- GMAIL / MESSAGING UI NOISE STRIPPER -----------------
GMAIL_SPAM_BANNER_REGEX = re.compile(
    r"why is this message in spam\??|this message is similar to messages that were identified as spam in the past\.?",
    re.IGNORECASE,
)

UI_NOISE_PATTERNS = [
    r"why is this message in spam\??",
    r"this message is similar to messages that were identified as spam in the past\.?",
    r"\breport as not spam\b",
    r"\bscraped screen content\b",
    r"\btype a message\b",
    r"\bforwarded many times\b",
    r"\bforwarded\b",
    r"\bto me\b",
]


def strip_app_ui_noise(text: str) -> tuple[str, bool]:
    raw = text or ""
    has_gmail_spam_banner = bool(GMAIL_SPAM_BANNER_REGEX.search(raw))
    cleaned = raw
    for pat in UI_NOISE_PATTERNS:
        cleaned = re.sub(pat, " ", cleaned, flags=re.IGNORECASE)
    return cleaned.strip(), has_gmail_spam_banner


# ----------------- ADVERSARIAL OBFUSCATION NORMALIZER -----------------
def normalize_adversarial_text(text: str) -> str:
    cleaned = re.sub(r"[\u200b-\u200f\ufeff]", "", text or "")
    cleaned = re.sub(
        r"\b([a-zA-Z])[\.\-\*_]([a-zA-Z])[\.\-\*_]([a-zA-Z])\b",
        r"\1\2\3",
        cleaned,
    )
    return cleaned


# ----------------- SENDER SPOOFING & OFFICIAL DOMAIN GUARD -----------------
PROTECTED_BRANDS = {
    "google": ["google.com", "gmail.com"],
    "microsoft": ["microsoft.com", "outlook.com", "office.com"],
    "netflix": ["netflix.com"],
    "amazon": ["amazon.com", "amazon.in"],
    "paypal": ["paypal.com"],
    "apple": ["apple.com", "icloud.com"],
    "hdfc": ["hdfcbank.com"],
    "sbi": ["sbi.co.in"],
    "icici": ["icicibank.com"],
    "paytm": ["paytm.com"],
    "phonepe": ["phonepe.com"],
}

ALL_OFFICIAL_DOMAINS = {d for domains in PROTECTED_BRANDS.values() for d in domains}


def extract_sender_domain(sender_raw: str) -> str:
    match = re.search(r"[\w\.-]+@([\w\.-]+)", (sender_raw or "").lower())
    return match.group(1) if match else ""


def is_verified_official_domain(domain: str) -> bool:
    if not domain:
        return False
    return any(domain == d or domain.endswith("." + d) for d in ALL_OFFICIAL_DOMAINS)


def inspect_sender_spoofing(sender_raw: str) -> tuple[float, List[str], bool]:
    sender_lower = (sender_raw or "").lower().strip()
    if not sender_lower:
        return 0.0, [], False

    actual_domain = extract_sender_domain(sender_lower)
    verified_official = is_verified_official_domain(actual_domain)

    reasons = []
    penalty = 0.0
    for brand, legit_domains in PROTECTED_BRANDS.items():
        if brand in sender_lower and actual_domain:
            is_valid = any(actual_domain == d or actual_domain.endswith("." + d) for d in legit_domains)
            if not is_valid:
                penalty += 0.60
                reasons.append(
                    f"Brand Spoofing: '{brand.capitalize()}' claimed from unverified domain '{actual_domain}'"
                )
                break
    return penalty, reasons, verified_official


# ----------------- FULL-HOSTNAME URL & UPI QR ("QUISHING") ENGINE -----------------
URL_REGEX = re.compile(
    r"(?:https?://)?(?:www\.)?(?:\d{1,3}(?:\.\d{1,3}){3}|(?:[a-zA-Z0-9-]+\.)+(?:co\.in|co\.uk|gov\.in|com|in|xyz|top|click|tk|ml|ga|cf|gq|work|zip|net|org|info|site|online|ly|co|gl|gd|edu)(?![a-zA-Z0-9_-]))(?:/[^\s<>\"')]*)?",
    re.IGNORECASE,
)
UPI_URI_REGEX = re.compile(r"upi://pay\?[^\s<>\"']+", re.IGNORECASE)
KNOWN_SHORTENERS = {"bit.ly", "tinyurl.com", "t.co", "goo.gl", "is.gd", "cutt.ly", "ow.ly"}
SUSPICIOUS_TLDS = (
    ".xyz", ".top", ".click", ".tk", ".ml", ".ga", ".cf", ".gq",
    ".work", ".zip", ".surf", ".monster", ".info", ".site", ".online"
)


def _normalize_hostname(raw_host: str) -> str:
    host = (raw_host or "").strip().lower().rstrip(".")
    if not host:
        return ""
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError:
        return host


def analyze_urls(text: str, external_urls: Optional[List[str]] = None):
    candidates: List[str] = list(URL_REGEX.findall(text))
    upi_matches: List[str] = list(UPI_URI_REGEX.findall(text))
    if external_urls:
        for u in external_urls[:MAX_URLS_PER_REQUEST]:
            if isinstance(u, str) and u.lower().startswith("upi://"):
                upi_matches.append(u)
            else:
                candidates.append(u)

    seen_domains = set()
    reports = []

    for upi_raw in upi_matches:
        parsed_upi = urlparse(upi_raw)
        qs = parse_qs(parsed_upi.query)
        pa = (qs.get("pa", [""])[0]).lower()
        am = qs.get("am", [""])[0]
        if not pa or pa in seen_domains:
            continue
        seen_domains.add(pa)
        score = 45
        indicators = [f"Direct UPI payment request to VPA '{pa}'"]
        if am:
            score += 20
            indicators.append(f"Pre-filled debit amount (INR {am}) embedded in QR/URI")
        if any(k in pa for k in ("refund", "prize", "kyc", "support", "helpdesk", "cashback")):
            score += 30
            indicators.append("Deceptive refund/support keyword inside UPI VPA handle")
        norm_score = min(100, score)
        level = "CRITICAL" if norm_score >= 70 else "WARNING"
        reports.append({
            "url": upi_raw[:120],
            "hostname": pa,
            "riskScore": norm_score,
            "threatLevel": level,
            "indicators": indicators,
        })

    for raw in candidates:
        if not isinstance(raw, str):
            continue
        url_str = raw.strip().rstrip(".,;)")
        if not url_str or len(url_str) > 2048 or "@" in url_str:
            continue

        has_explicit_http = url_str.lower().startswith("http://")
        parse_target = url_str if url_str.lower().startswith(("http://", "https://")) else f"http://{url_str}"

        try:
            parsed = urlparse(parse_target)
        except ValueError:
            continue

        hostname = _normalize_hostname(parsed.hostname or "")
        if not hostname or hostname in seen_domains:
            continue
        seen_domains.add(hostname)

        score = 0
        indicators = []

        if re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", hostname):
            score += 55
            indicators.append("Direct IP address URL (No verified DNS)")
        if hostname in KNOWN_SHORTENERS:
            score += 40
            indicators.append("Obfuscated URL shortener hiding destination")
        if hostname.count(".") >= 3:
            score += 25
            indicators.append(f"Excessive subdomain nesting ({hostname.count('.')} dots)")
        if "xn--" in hostname:
            score += 45
            indicators.append("Punycode homograph domain spoofing")
        if any(hostname.endswith(t) for t in SUSPICIOUS_TLDS):
            score += 35
            indicators.append("High-risk / disposable Top-Level Domain (TLD)")
        if has_explicit_http:
            score += 15
            indicators.append("Unencrypted HTTP link (No TLS)")

        norm_score = min(100, score)
        level = "CRITICAL" if norm_score >= 70 else ("WARNING" if norm_score >= 35 else "CLEAN")
        reports.append({
            "url": url_str,
            "hostname": hostname,
            "riskScore": norm_score,
            "threatLevel": level,
            "indicators": indicators or ["Verified standard domain structure"],
        })

    reports.sort(key=lambda x: x["riskScore"], reverse=True)
    worst_ratio = (reports[0]["riskScore"] / 100.0) if reports else 0.0
    return reports, worst_ratio


# ----------------- MULTI-CHANNEL INTENT & SOCIAL ENGINEERING RULES -----------------
INTENT_RULES = [
    (
        r"\b(kyc|pan card|aadhaar|account blocked|account suspended|verify your account|reactivate)\b",
        0.35,
        "Account/KYC suspension pressure",
    ),
    (
        r"(?:\b(?:share|enter|send|tell(?:\s+me)?)\s+(?:your\s+)?)?\b(otp|upi\s+pin|password|cvv|card\s+number)\b",
        0.45,
        "Asks for OTP / UPI PIN / credentials",
    ),
    (
        r"\b(you have won|you won|claim your prize|lottery winner|jackpot|cash reward|claim free gift)\b",
        0.30,
        "Unsolicited prize / reward lure",
    ),
    (
        r"\b(save the internet settings|install apk|download apk|allow unknown sources|anydesk|teamviewer|screen share)\b",
        0.40,
        "Remote-access / APK side-loading prompt",
    ),
    (
        r"\b(digital arrest|cyber crime|mumbai police|cbi|trai|customs seized|illegal parcel|narcotics|arrest warrant)\b",
        0.45,
        "Law-enforcement / Digital Arrest coercion",
    ),
    (
        r"\b(like videos and earn|youtube task|telegram task|prepaid task|part time job.*daily|review and earn)\b",
        0.35,
        "Messaging task-scam / prepaid job lure",
    ),
]


def analyze_intent_rules(text_lower: str) -> tuple[float, List[str]]:
    boost = 0.0
    triggers = []
    for pattern, weight, label in INTENT_RULES:
        match = re.search(pattern, text_lower)
        if match:
            boost += weight
            triggers.append(f"{label} (matched '{match.group(0)}')")
    return min(0.65, boost), triggers


# ----------------- MESSAGE-SPECIFIC REASONS -----------------
def build_reasons(
    tier: str,
    sender_reasons: List[str],
    sorted_urls: List[Dict[str, Any]],
    rule_reasons: List[str],
    ml_prob: float,
    sender_domain: str,
    benign_event: bool,
    verified_official: bool,
    channel_notes: Optional[List[str]] = None,
) -> List[str]:
    reasons: List[str] = []

    if tier == "LOW":
        if verified_official and sender_domain:
            reasons.append(f"Verified official domain '{sender_domain}' with no suspicious links or credential pressure")
        if benign_event:
            reasons.append("Event/newsletter wording with no risky links, sender or credential requests")
        if sender_domain and not verified_official:
            reasons.append(f"Sender domain '{sender_domain}' does not match any protected brand")
        if sorted_urls:
            hosts = ", ".join(u["hostname"] for u in sorted_urls[:3])
            reasons.append(f"{len(sorted_urls)} link(s) checked, none flagged: {hosts}")
        else:
            reasons.append("No links found in the message")
        if not rule_reasons:
            reasons.append("No OTP, KYC, Digital Arrest, or APK-install pressure found")
        if ml_prob < 0.25:
            reasons.append(f"Text classifier scored it low ({int(ml_prob * 100)}% scam probability)")
        return list(dict.fromkeys(reasons))[:MAX_REASONS]

    reasons.extend(sender_reasons)
    if channel_notes:
        reasons.extend(channel_notes)
    if sorted_urls and sorted_urls[0]["riskScore"] > 0:
        worst = sorted_urls[0]
        reasons.append(f"{worst['indicators'][0]} — link '{worst['url']}'")
        reasons.extend(f"{ind} — link '{worst['url']}'" for ind in worst["indicators"][1:])
    reasons.extend(rule_reasons)
    if ml_prob >= 0.65 and len(reasons) < MAX_REASONS:
        reasons.append(f"Text classifier flags social-engineering wording ({int(ml_prob * 100)}% confidence)")
    if not reasons:
        reasons.append("Overall pattern is unusual; verify the sender/caller independently")
    return list(dict.fromkeys(reasons))[:MAX_REASONS]


# ----------------- FUSION FORMULATION -----------------
def fuse_signals(
    item_id: str,
    text: str,
    ml_prob: float,
    sorted_urls: List[Dict[str, Any]],
    worst_url_ratio: float,
    sender_penalty: float,
    sender_reasons: List[str],
    model_ver: str,
    extra_fields: Optional[Dict[str, Any]] = None,
    sender_domain: str = "",
    verified_official: bool = False,
    channel_boost: float = 0.0,
    channel_notes: Optional[List[str]] = None,
    category_override: Optional[str] = None,
):
    normalized = normalize_adversarial_text(text)
    text_lower = normalized.lower()
    rule_boost, rule_reasons = analyze_intent_rules(text_lower)
    is_benign_event = bool(
        re.search(r"\b(hackathon|workshop|techfest|grand finale|problem statement|registration)\b", text_lower)
    )

    composite = (
        (ml_prob * 45.0)
        + (worst_url_ratio * 35.0)
        + (sender_penalty * 20.0)
        + (rule_boost * 40.0)
        + (channel_boost * 100.0)
    )

    if (worst_url_ratio >= 0.55 or sender_penalty >= 0.50) and (ml_prob >= 0.25 or rule_boost >= 0.25):
        composite = max(composite, 84.0)
    elif category_override == "VISHING" and rule_boost >= 0.40:
        composite = max(composite, 82.0)
    elif (worst_url_ratio >= 0.40 or rule_boost >= 0.40) and (ml_prob >= 0.25 or rule_boost >= 0.35):
        composite = max(composite, 72.0)
    elif rule_boost >= 0.35 and ml_prob >= 0.70:
        composite = max(composite, 75.0)

    if verified_official and worst_url_ratio == 0.0 and sender_penalty == 0.0 and rule_boost == 0.0:
        composite = min(composite, 18.0)

    if (
        is_benign_event
        and worst_url_ratio == 0.0
        and sender_penalty == 0.0
        and rule_boost == 0.0
        and channel_boost == 0.0
    ):
        composite = min(composite, 24.0)

    final_score = int(round(max(1.0, min(99.0, composite))))

    tier = "HIGH" if final_score >= 70 else ("MEDIUM" if final_score >= 35 else "LOW")
    if tier == "HIGH" and category_override:
        category = category_override
    else:
        category = "PHISHING" if tier == "HIGH" else ("SUSPICIOUS" if tier == "MEDIUM" else "SAFE")

    ordered_reasons = build_reasons(
        tier=tier,
        sender_reasons=sender_reasons,
        sorted_urls=sorted_urls,
        rule_reasons=rule_reasons,
        ml_prob=ml_prob,
        sender_domain=sender_domain,
        benign_event=is_benign_event and final_score <= 24,
        verified_official=verified_official,
        channel_notes=channel_notes,
    )

    result: Dict[str, Any] = {
        "id": item_id,
        "riskScore": final_score,
        "riskLevel": tier,
        "category": category,
        "mlProbability": round(ml_prob, 4),
        "reasons": ordered_reasons,
        "sortedThreatUrls": sorted_urls,
        "urlCount": len(sorted_urls),
        "modelVersion": model_ver,
    }
    if extra_fields:
        result.update(extra_fields)
    return result


# ----------------- REQUEST SCHEMAS -----------------
class EmailRequest(BaseModel):
    id: Optional[str] = Field(default="msg_001", max_length=128)
    subject: Optional[str] = Field(default="", max_length=2000)
    sender: Optional[str] = Field(default="", max_length=500)
    body: Optional[str] = Field(default="", max_length=EMAIL_MAX_CHARS)
    urls: Optional[List[str]] = Field(default_factory=list, max_length=MAX_URLS_PER_REQUEST)


class SMSRequest(BaseModel):
    id: Optional[str] = Field(default="sms_001", max_length=128)
    text: str = Field(min_length=1, max_length=SMS_MAX_CHARS)


class MessagingRequest(BaseModel):
    id: Optional[str] = Field(default="chat_001", max_length=128)
    platform: Optional[str] = Field(default="WHATSAPP", max_length=32)
    sender: Optional[str] = Field(default="", max_length=200)
    text: str = Field(min_length=1, max_length=SMS_MAX_CHARS)
    isForwarded: Optional[bool] = Field(default=False)
    urls: Optional[List[str]] = Field(default_factory=list, max_length=MAX_URLS_PER_REQUEST)


class VishingRequest(BaseModel):
    id: Optional[str] = Field(default="call_001", max_length=128)
    transcript: str = Field(min_length=1, max_length=SMS_MAX_CHARS)
    callerNumber: Optional[str] = Field(default="", max_length=64)


class BatchEmailRequest(BaseModel):
    emails: List[EmailRequest] = Field(min_length=1, max_length=MAX_BATCH_SIZE)


class EntityVerifyRequest(BaseModel):
    text: str = Field(..., min_length=3, max_length=10000)
    sender: Optional[str] = Field(default="", max_length=300)
    url: Optional[str] = Field(default="", max_length=1000)


# ----------------- AUDIO & WEB VERIFICATION HELPERS -----------------
async def _transcribe_audio_file(tmp_path: str) -> str:
    api_key = os.getenv("OPENAI_API_KEY")
    if api_key:
        async with httpx.AsyncClient(timeout=45.0) as client:
            with open(tmp_path, "rb") as f:
                resp = await client.post(
                    "https://api.openai.com/v1/audio/transcriptions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    files={"file": (os.path.basename(tmp_path), f)},
                    data={"model": "whisper-1"},
                )
            resp.raise_for_status()
            return resp.json().get("text", "").strip()

    try:
        from faster_whisper import WhisperModel  # type: ignore

        model = WhisperModel("base", compute_type="int8")
        segments, _ = model.transcribe(tmp_path)
        return " ".join(seg.text.strip() for seg in segments).strip()
    except Exception as exc:
        raise HTTPException(
            status_code=501,
            detail="Audio transcription requires OPENAI_API_KEY or faster-whisper on server.",
        ) from exc


async def _search_web_snippets(query: str, max_items: int = 3) -> List[Dict[str, str]]:
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            r = await client.get(
                "https://api.duckduckgo.com/",
                params={"q": query, "format": "json", "no_html": "1", "skip_disambig": "1"},
            )
            if r.status_code != 200:
                return []
            data = r.json()
            out: List[Dict[str, str]] = []
            if data.get("AbstractText"):
                out.append({
                    "title": data.get("Heading") or query,
                    "snippet": data["AbstractText"],
                    "url": data.get("AbstractURL") or "",
                })
            for item in data.get("RelatedTopics", [])[:max_items]:
                if isinstance(item, dict) and item.get("Text"):
                    out.append({
                        "title": query,
                        "snippet": item["Text"],
                        "url": item.get("FirstURL") or "",
                    })
            return out[:max_items]
    except Exception:
        return []


# ----------------- ENDPOINTS -----------------
@app.get("/health")
def health():
    if "email_meta" not in artifacts or "sms_meta" not in artifacts:
        raise HTTPException(status_code=503, detail="Models not loaded")
    return {
        "status": "OPERATIONAL",
        "version": "4.2.0",
        "models": [artifacts["email_meta"]["model_version"], artifacts["sms_meta"]["model_version"]],
    }


@app.post("/predict/email")
def predict_email(req: EmailRequest):
    if "email_vectorizer" not in artifacts or "email_model" not in artifacts:
        raise HTTPException(status_code=503, detail="Email model unavailable")

    raw_joined = f"{req.subject or ''} {req.body or ''}".strip()
    stripped_ui, has_spam_banner = strip_app_ui_noise(raw_joined)
    raw_full = normalize_adversarial_text(stripped_ui)
    cleaned = clean_text(raw_full)[:EMAIL_MAX_CHARS]
    if not cleaned:
        raise HTTPException(status_code=422, detail="Text empty")

    vec = artifacts["email_vectorizer"].transform([cleaned])
    ml_prob = float(artifacts["email_model"].predict_proba(vec)[0, 1])
    sorted_urls, worst_ratio = analyze_urls(raw_full, req.urls or [])
    s_pen, s_reasons, verified_official = inspect_sender_spoofing(req.sender or "")

    channel_boost = 0.22 if has_spam_banner else 0.0
    channel_notes = ["Mail client already quarantined thread in Spam folder"] if has_spam_banner else []

    return fuse_signals(
        req.id or "msg_001",
        raw_full,
        ml_prob,
        sorted_urls,
        worst_ratio,
        s_pen,
        s_reasons,
        artifacts["email_meta"]["model_version"],
        sender_domain=extract_sender_domain(req.sender or ""),
        verified_official=verified_official,
        channel_boost=channel_boost,
        channel_notes=channel_notes,
    )


@app.post("/predict/sms")
def predict_sms(req: SMSRequest):
    if "sms_vectorizer" not in artifacts or "sms_model" not in artifacts:
        raise HTTPException(status_code=503, detail="SMS model unavailable")

    stripped_ui, _ = strip_app_ui_noise(req.text)
    normalized = normalize_adversarial_text(stripped_ui)
    cleaned = clean_text(normalized)[:SMS_MAX_CHARS]
    if not cleaned:
        raise HTTPException(status_code=422, detail="SMS empty")

    vec = artifacts["sms_vectorizer"].transform([cleaned])
    proba = artifacts["sms_model"].predict_proba(vec)[0]
    scam_prob, sms_sub_category = decide(proba)
    sorted_urls, worst_ratio = analyze_urls(normalized)

    extra = {
        "smsClassification": sms_sub_category,
        "spamProbability": round(float(proba[1]), 4),
        "smishingProbability": round(float(proba[2]), 4),
    }

    return fuse_signals(
        req.id or "sms_001",
        normalized,
        scam_prob,
        sorted_urls,
        worst_ratio,
        0.0,
        [],
        artifacts["sms_meta"]["model_version"],
        extra_fields=extra,
    )


@app.post("/predict/message")
def predict_message(req: MessagingRequest):
    if "sms_vectorizer" not in artifacts or "sms_model" not in artifacts:
        raise HTTPException(status_code=503, detail="Messaging model unavailable")

    stripped_ui, _ = strip_app_ui_noise(req.text)
    normalized = normalize_adversarial_text(stripped_ui)
    cleaned = clean_text(normalized)[:SMS_MAX_CHARS]
    if not cleaned:
        raise HTTPException(status_code=422, detail="Message empty")

    vec = artifacts["sms_vectorizer"].transform([cleaned])
    proba = artifacts["sms_model"].predict_proba(vec)[0]
    scam_prob, _ = decide(proba)
    sorted_urls, worst_ratio = analyze_urls(normalized, req.urls or [])

    channel_boost = 0.0
    channel_notes: List[str] = []
    if req.isForwarded:
        channel_boost += 0.12
        channel_notes.append(f"Forwarded {req.platform or 'messaging'} chain indicator")
    sender_clean = (req.sender or "").strip()
    if sender_clean.startswith("+") and not sender_clean.startswith("+91"):
        channel_boost += 0.18
        channel_notes.append(f"Unsaved international sender '{sender_clean}'")

    return fuse_signals(
        req.id or "chat_001",
        normalized,
        scam_prob,
        sorted_urls,
        worst_ratio,
        0.0,
        [],
        artifacts["sms_meta"]["model_version"],
        extra_fields={"platform": (req.platform or "WHATSAPP").upper()},
        channel_boost=channel_boost,
        channel_notes=channel_notes,
    )


@app.post("/predict/vishing")
def predict_vishing(req: VishingRequest):
    if "sms_vectorizer" not in artifacts or "sms_model" not in artifacts:
        raise HTTPException(status_code=503, detail="Voice vishing model unavailable")

    normalized = normalize_adversarial_text(req.transcript)
    cleaned = clean_text(normalized)[:SMS_MAX_CHARS]
    if not cleaned:
        raise HTTPException(status_code=422, detail="Transcript empty")

    vec = artifacts["sms_vectorizer"].transform([cleaned])
    proba = artifacts["sms_model"].predict_proba(vec)[0]
    scam_prob, _ = decide(proba)
    sorted_urls, worst_ratio = analyze_urls(normalized)

    channel_boost = 0.0
    channel_notes: List[str] = []
    caller = (req.callerNumber or "").strip()
    if caller and caller.lower() != "unknown":
        if caller.startswith("+") and not caller.startswith("+91"):
            channel_boost += 0.18
            channel_notes.append(f"International VOIP/ISD caller prefix '{caller}'")
        elif caller.startswith("140"):
            channel_boost += 0.10
            channel_notes.append(f"Unverified telemarketer header '{caller}'")

    return fuse_signals(
        req.id or "call_001",
        normalized,
        scam_prob,
        sorted_urls,
        worst_ratio,
        0.0,
        [],
        "vishing-v1.0",
        extra_fields={"channel": "VOICE_CALL", "callerNumber": caller},
        channel_boost=channel_boost,
        channel_notes=channel_notes,
        category_override="VISHING",
    )


@app.post("/predict/vishing/audio")
async def predict_vishing_audio(
    file: UploadFile = File(...),
    callerNumber: str = Form(default="unknown"),
):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in ALLOWED_AUDIO_EXTS:
        raise HTTPException(status_code=422, detail=f"Unsupported audio format: {ext}")

    raw_bytes = await file.read()
    if not raw_bytes or len(raw_bytes) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=422, detail="Empty or oversized audio file (max 15 MB)")

    with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tmp:
        tmp.write(raw_bytes)
        tmp_path = tmp.name

    try:
        transcript = await _transcribe_audio_file(tmp_path)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    if not transcript:
        raise HTTPException(status_code=422, detail="Could not transcribe speech from recording")

    audit = predict_vishing(VishingRequest(id="audio_call", transcript=transcript, callerNumber=callerNumber))
    audit["transcript"] = transcript
    return audit


@app.post("/verify/entity")
async def verify_entity(req: EntityVerifyRequest):
    domain = ""
    if req.url:
        parsed = urlparse(req.url if req.url.startswith("http") else f"https://{req.url}")
        domain = (parsed.hostname or "").lower().removeprefix("www.")
    elif req.sender and "@" in req.sender:
        domain = req.sender.split("@", 1)[1].strip("> ").lower()

    candidates = re.findall(r"\b([A-Z][a-zA-Z0-9&.-]+(?:\s+[A-Z][a-zA-Z0-9&.-]+){0,3})\b", req.text)
    skip = {"Dear", "Customer", "Hello", "Sir", "Madam", "Urgent", "Alert", "Click", "Here"}
    entity = next((c.strip() for c in candidates if c.strip() not in skip), "") or domain or "Unidentified Entity"

    low = req.text.lower()
    scam_type = "Social Engineering / Scam Check"
    if any(w in low for w in ["otp", "pin", "cvv", "kyc", "aadhaar", "pan"]):
        scam_type = "KYC / Credential Phishing"
    elif any(w in low for w in ["digital arrest", "cyber crime", "police", "cbi", "trai", "parcel"]):
        scam_type = "Authority / Digital Arrest Impersonation"
    elif any(w in low for w in ["fee", "interview", "registration", "deposit", "refund"]):
        scam_type = "Advance-Fee / Job-Refund Scam"
    elif any(w in low for w in ["accident", "hospital", "emergency", "bete", "son"]):
        scam_type = "Emergency Impersonation"

    info_hits = await _search_web_snippets(f"{entity} official website")
    fraud_hits = await _search_web_snippets(f"{entity} {scam_type} scam fraud complaint")
    scam_hits_count = sum(
        1 for h in fraud_hits if any(k in h["snippet"].lower() for k in ["scam", "fraud", "fake", "complaint"])
    )

    verdict = "CAUTION"
    if scam_hits_count >= 2:
        verdict = "HIGH_SCAM_MENTIONS"
    elif info_hits and scam_hits_count == 0:
        verdict = "WEB_PRESENCE_FOUND"

    return {
        "entity": entity,
        "domain": domain,
        "scamType": scam_type,
        "verdict": verdict,
        "scamMentionsCount": scam_hits_count,
        "webEvidence": (info_hits + fraud_hits)[:4],
        "advice": [
            "Official website ya helpline par khud jaakar verify karein; message ke link/number par bharosa na karein.",
            "Interview/KYC/registration fee ya OTP/UPI PIN kabhi share na karein.",
        ],
    }


@app.post("/predict/email/batch")
def predict_email_batch(req: BatchEmailRequest):
    return {"count": len(req.emails), "results": [predict_email(m) for m in req.emails]}
