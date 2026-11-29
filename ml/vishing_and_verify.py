import os
import re
import tempfile
from typing import Optional
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

router = APIRouter()

ALLOWED_AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".webm", ".aac"}
MAX_AUDIO_BYTES = 15 * 1024 * 1024  # 15 MB


class EntityVerifyRequest(BaseModel):
    text: str = Field(..., min_length=3, max_length=10000)
    sender: Optional[str] = Field(default="", max_length=300)
    url: Optional[str] = Field(default="", max_length=1000)


def extract_entity_candidates(text: str, sender: str = "", url: str = "") -> dict:
    domain = ""
    if url:
        parsed = urlparse(url if url.startswith("http") else f"https://{url}")
        domain = (parsed.hostname or "").lower().removeprefix("www.")
    elif sender and "@" in sender:
        domain = sender.split("@", 1)[1].strip("> ").lower()

    # Capitalized multi-word org/brand names or known scam/scheme terms
    org_matches = re.findall(
        r"\b([A-Z][a-zA-Z0-9&.-]+(?:\s+[A-Z][a-zA-Z0-9&.-]+){0,3})\b",
        text,
    )
    ignore = {"Dear", "Customer", "Hello", "Sir", "Madam", "Urgent", "Alert", "Click", "Here"}
    firm_name = next((m.strip() for m in org_matches if m.strip() not in ignore), "")

    scam_type = "General Social Engineering"
    low = text.lower()
    if any(k in low for k in ["otp", "pin", "cvv", "kyc", "aadhaar"]):
        scam_type = "Credential / KYC Phishing"
    elif any(k in low for k in ["digital arrest", "cyber crime", "police", "cbi", "trai", "parcel"]):
        scam_type = "Authority / Digital Arrest Impersonation"
    elif any(k in low for k in ["fee", "registration", "interview", "deposit", "refund"]):
        scam_type = "Advance-Fee / Job-Refund Scam"
    elif any(k in low for k in ["accident", "hospital", "emergency", "bete", "son"]):
        scam_type = "Emergency Impersonation / Extortion"

    return {
        "firmOrEntity": firm_name or domain or "Unknown Sender",
        "domain": domain,
        "scamType": scam_type,
    }


async def search_web_snippets(query: str, max_results: int = 4) -> list[dict]:
    # Uses DuckDuckGo Instant Answer / HTML endpoint without requiring extra SDKs
    params = {"q": query, "format": "json", "no_html": "1", "skip_disambig": "1"}
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            resp = await client.get("https://api.duckduckgo.com/", params=params)
            if resp.status_code != 200:
                return []
            data = resp.json()
            results = []
            if data.get("AbstractText"):
                results.append({
                    "title": data.get("Heading") or query,
                    "snippet": data.get("AbstractText"),
                    "url": data.get("AbstractURL") or "",
                })
            for topic in data.get("RelatedTopics", [])[:max_results]:
                if isinstance(topic, dict) and topic.get("Text"):
                    results.append({
                        "title": query,
                        "snippet": topic.get("Text"),
                        "url": topic.get("FirstURL") or "",
                    })
            return results[:max_results]
    except Exception:
        return []


async def transcribe_audio_file(tmp_path: str) -> str:
    # Option A: OpenAI-compatible Whisper API if OPENAI_API_KEY is configured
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

    # Option B: Local faster-whisper if installed on server
    try:
        from faster_whisper import WhisperModel  # type: ignore

        model = WhisperModel("base", compute_type="int8")
        segments, _ = model.transcribe(tmp_path)
        return " ".join(seg.text.strip() for seg in segments).strip()
    except Exception as exc:
        raise HTTPException(
            status_code=501,
            detail="Audio STT not configured: set OPENAI_API_KEY or install faster-whisper.",
        ) from exc


@router.post("/predict/vishing/audio")
async def predict_vishing_audio(
    file: UploadFile = File(...),
    callerNumber: str = Form(default="unknown"),
):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in ALLOWED_AUDIO_EXTS:
        raise HTTPException(status_code=422, detail=f"Unsupported audio format: {ext}")

    content = await file.read()
    if not content or len(content) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=422, detail="Empty or oversized audio file (max 15 MB).")

    with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tmp:
        tmp.write(content)
        tmp_path = tmp.name

    try:
        transcript = await transcribe_audio_file(tmp_path)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    if not transcript:
        raise HTTPException(status_code=422, detail="Could not transcribe speech from audio.")

    # Call your existing vishing scorer function in ml/main.py:
    # result = score_vishing_transcript(transcript=transcript, caller_number=callerNumber)
    return {
        "callerNumber": callerNumber,
        "transcript": transcript,
        "nextStep": "Pass `transcript` into existing /predict/vishing scorer",
    }


@router.post("/verify/entity")
async def verify_entity(req: EntityVerifyRequest):
    info = extract_entity_candidates(req.text, req.sender or "", req.url or "")
    entity = info["firmOrEntity"]
    scam_type = info["scamType"]

    entity_hits = await search_web_snippets(f"{entity} official website reviews")
    scam_hits = await search_web_snippets(f"{entity} {scam_type} fraud report")

    scam_mentions = sum(
        1 for item in scam_hits if any(w in item["snippet"].lower() for w in ["scam", "fraud", "fake", "complaint"])
    )

    verdict = "CAUTION"
    if scam_mentions >= 2:
        verdict = "HIGH_SCAM_MENTIONS"
    elif entity_hits and scam_mentions == 0:
        verdict = "WEB_PRESENCE_FOUND"

    guidance = [
        "Verify official websites/numbers independently rather than trusting links or numbers inside the message.",
        "Never pay advance registration/interview/KYC fees or share OTP/PIN over calls or chats.",
        "If financial fraud or coercion is involved, report via 1930 or the Chakshu portal.",
    ]

    return {
        "entity": entity,
        "domain": info["domain"],
        "scamType": scam_type,
        "verdict": verdict,
        "scamMentionsCount": scam_mentions,
        "webEvidence": (entity_hits + scam_hits)[:4],
        "verificationGuidance": guidance,
    }