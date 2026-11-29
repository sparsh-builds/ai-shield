# AI-Shield: Real-Time Omni-Channel Phishing, Smishing & Vishing Defense

AI-Shield is a real-time multi-channel cyber threat detection and response system designed to protect users across **Emails, SMS, Instant Messaging (WhatsApp/Telegram), UPI Payment Links ("Quishing"), and Live Voice Calls ("Vishing")**.

Unlike traditional static spam filters or caller-ID directories, AI-Shield fuses **machine learning text classifiers** with **adversarial normalization, sender spoofing checks, URL/UPI heuristic analysis, and social-engineering intent rules** to deliver explainable risk scores (`1–99`), on-screen overlay alerts, and instant cybercrime reporting workflows.

---

## Key Capabilities

- **Omni-Channel Threat Engine (FastAPI + Scikit-Learn):**
  - **Email Phishing (`/predict/email` & `/predict/email/batch`):** Detects brand/domain spoofing (HDFC, SBI, ICICI, Paytm, PhonePe, Google, Microsoft, Apple, Amazon, Netflix, PayPal), mail-client spam banners, and credential-harvesting lures.
  - **SMS & Messaging Smishing (`/predict/sms` & `/predict/message`):** Classifies messages into `HAM`, `SPAM`, or `SMISHING`, flags forwarded chains, international/unsaved senders, and prepaid task scams.
  - **Live Call Vishing (`/predict/vishing`):** Analyzes call transcripts for *Digital Arrest*, fake TRAI/CBI/Cyber Crime coercion, OTP/UPI PIN extraction, and suspicious international/telemarketer caller prefixes.
- **URL & UPI "Quishing" Inspection:**
  - Flags direct IPv4 URLs, URL shorteners (`bit.ly`, `tinyurl.com`, `t.co`, etc.), punycode (`xn--`) homograph attacks, excessive subdomain nesting, disposable TLDs (`.xyz`, `.top`, `.click`, `.tk`, etc.), unencrypted HTTP links, and `upi://pay?` payment traps with pre-filled amounts or deceptive refund/KYC handles.
- **Android Native Overlay & Accessibility Bridge (`withShieldBridge.js`):**
  - **`ShieldAccessibilityService`:** Extracts on-screen text, sender email addresses, and embedded hyperlinks from Gmail, SMS, WhatsApp, and Telegram while ignoring launcher/SystemUI screens.
  - **`FloatingBubbleService`:** Provides a draggable on-screen audit bubble that scans active app content and displays a color-coded risk card (`SAFE`, `SUSPICIOUS`, `HIGH RISK`) with haptic/audio cues and a 5-second auto-dismiss timer.
  - **`VishingMonitorService`:** Foreground call-monitoring service using `SpeechRecognizer` to detect high-risk scam cues during active calls.
- **User Protection & Response Workflows (`App.tsx`):**
  - Interactive sandbox with **Email**, **SMS**, and **Voice** modes plus one-tap demo presets.
  - Persistent audit history and trusted family guardian contact storage via `AsyncStorage`.
  - One-tap threat evidence copy, direct **1930** cybercrime helpline dialing, **Sanchar Saathi Chakshu** portal access, and pre-filled **Family Guardian SMS alerts**.

---

## Project Architecture

```text
ai-shield/
├── ml/
│   ├── main.py              # FastAPI inference & multi-signal fusion engine
│   ├── preprocess.py        # Text cleaning and normalization utilities
│   ├── train_sms.py         # SMS multi-class decision logic
│   ├── test_main.py         # Automated pytest suite (API, rules, URL/UPI, edge cases)
│   └── models/              # Trained joblib vectorizers, classifiers & metadata
└── frontend/
    ├── App.tsx              # React Native UI, sandbox, history & 1930/guardian actions
    └── plugins/
        └── withShieldBridge.js  # Expo config plugin generating native Kotlin services
```

---

## Fusion Scoring Pipeline

AI-Shield combines multiple independent risk signals into a bounded risk score (`1–99`) and tier (`LOW`, `MEDIUM`, `HIGH`):

1. **ML Probability (`45%` weight):** Calibrated probability from trained Email (`email-v1.0`) or SMS/Text (`sms-v1.0`) classifiers after stripping UI noise and zero-width/obfuscated characters.
2. **URL / UPI Heuristic Ratio (`35%` weight):** Worst threat score across all extracted URLs and `upi://pay` URIs.
3. **Intent & Coercion Rules (`40%` boost):** Regex rules for KYC/account suspension, OTP/PIN/CVV requests, prize lures, APK/remote-access prompts (`AnyDesk`, `TeamViewer`), Digital Arrest coercion, and task scams.
4. **Sender & Channel Context (`20%` penalty + channel boosts):** Brand-domain mismatch detection, forwarded message indicators, and international/VOIP caller prefixes.
5. **Verified Safe Guardrails:** Caps scores for verified official domains and benign academic/event announcements when no malicious indicators are present.

---

## API Reference

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/health` | `GET` | Service status and loaded ML model versions |
| `/predict/email` | `POST` | Analyzes email `subject`, `sender`, `body`, and `urls` |
| `/predict/email/batch` | `POST` | Batch analysis for up to 50 emails |
| `/predict/sms` | `POST` | Analyzes SMS `text` and returns `HAM` / `SPAM` / `SMISHING` probabilities |
| `/predict/message` | `POST` | Analyzes WhatsApp/Telegram messages with `platform`, `sender`, and `isForwarded` context |
| `/predict/vishing` | `POST` | Analyzes live call `transcript` and `callerNumber` for voice scam indicators |

---

## Setup & Local Execution

### 1. Backend & ML Engine (`ml/`)

```bash
# Activate virtual environment (Windows)
venv\Scripts\activate

# Install dependencies (if not already installed)
pip install fastapi uvicorn scikit-learn joblib pydantic pytest httpx

# Run automated test suite
python -m pytest -v

# Start FastAPI server locally
cd ml
uvicorn main:app --host 127.0.0.1 --port 8000
```

### 2. Quick API Verification (`Windows cmd.exe`)

```cmd
curl.exe -X POST "http://127.0.0.1:8000/predict/vishing" -H "Content-Type: application/json" -d "{\"callerNumber\": \"+92-3001234567\", \"transcript\": \"I am calling from Mumbai Police Cyber Crime. You are under digital arrest. Stay on call and share your OTP immediately.\"}"
```

### 3. Mobile Frontend (`frontend/`)

```bash
cd frontend
npm install
npx expo start
```

> **Note:** Native Android features (`FloatingBubbleService`, `ShieldAccessibilityService`, and `VishingMonitorService`) are wired via `frontend/plugins/withShieldBridge.js` and require an Android development/release build (`npx expo prebuild` / EAS / Gradle build) along with **Display over other apps**, **Accessibility**, **Microphone**, and **Phone State** permissions.

---

## Disclaimer

AI-Shield is an assistive threat-detection tool built for educational and defensive security purposes. Always verify sensitive financial or legal requests independently through official bank or government channels.