# 📧 Mail Token Reducer

A two-service system that **fetches Gmail emails** via OAuth 2.0 and runs them through an **aggressive NLP token-reduction pipeline** — stripping HTML, removing filler, filtering low-value tokens with a transformer model, and chunking by semantic meaning — so that downstream LLMs see only the densest, most relevant text.

---

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Pipeline Stages](#pipeline-stages)
- [Project Structure](#project-structure)
- [Tech Stack](#tech-stack)
- [Prerequisites](#prerequisites)
- [Setup & Installation](#setup--installation)
- [Running](#running)
- [API Reference](#api-reference)
- [Configuration](#configuration)
- [How It Works — In Depth](#how-it-works--in-depth)

---

## Architecture Overview

The system is composed of **two microservices** and a **frontend UI**:

```
┌──────────────────────────────────────────────────────────────────────┐
│                          USER'S BROWSER                              │
│                                                                      │
│   index.html (Login)  ──►  dashboard.html (Results & Stats)          │
└───────────┬──────────────────────────┬───────────────────────────────┘
            │ /auth                    │ /api/emails/fetch?userid=...
            ▼                          ▼
┌──────────────────────────────────────────────────────────────────────┐
│               NODE.JS  EXPRESS  SERVER  (:3000)                      │
│                                                                      │
│   ┌─────────┐   ┌──────────────┐   ┌─────────────────────────────┐  │
│   │  /auth  │   │ /oauth2callback│  │  /api/emails/fetch          │  │
│   │         │   │               │   │                             │  │
│   │ Google  │   │ Exchange code │   │ 1. Load tokens from DB      │  │
│   │ OAuth2  │◄──│ for tokens,   │   │ 2. Fetch raw email (Gmail)  │  │
│   │ Redirect│   │ save to DB,   │   │ 3. POST to Python service   │  │
│   │         │   │ redirect      │   │ 4. Return processed chunks  │  │
│   └─────────┘   └──────┬───────┘   └──────────┬──────────────────┘  │
│                         │                      │                     │
│                         ▼                      │                     │
│               ┌──────────────────┐             │                     │
│               │    MariaDB       │             │                     │
│               │  user_activity   │             │                     │
│               │  (tokens, email) │             │                     │
│               └──────────────────┘             │                     │
└────────────────────────────────────────────────┼─────────────────────┘
                                                 │
                                                 │  HTTP POST
                                                 │  /process_email
                                                 ▼
┌──────────────────────────────────────────────────────────────────────┐
│              PYTHON  FASTAPI  SERVICE  (:8001)                       │
│                                                                      │
│   ┌─────────────┐  ┌───────────┐  ┌──────────┐  ┌───────────────┐  │
│   │   Stage 1   │  │  Stage 2  │  │ Stage 3  │  │    Stage 4    │  │
│   │             │  │           │  │          │  │               │  │
│   │ MIME Unpack │─►│ Defluff & │─►│ LLMLingua│─►│   Semantic    │  │
│   │ + HTML      │  │ Stopword  │  │ -2 Filter│  │   Chunking    │  │
│   │ Sanitize    │  │ Removal   │  │          │  │               │  │
│   └─────────────┘  └───────────┘  └──────────┘  └───────────────┘  │
│                                                                      │
│   Models loaded at startup:                                          │
│     • microsoft/llmlingua-2-bert-base-multilingual-cased-meetingbank │
│     • all-MiniLM-L6-v2        (22M params, sentence embeddings)     │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Pipeline Stages

The raw email passes through **four sequential stages**, each reducing token count further:

```
  Raw MIME Email (base64url)
         │
         ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  STAGE 1 — MIME Unpacking & HTML Sanitization                │
  │                                                              │
  │  • Python email.parser traverses multipart MIME structure    │
  │  • Skips attachments, extracts text/html or text/plain      │
  │  • BeautifulSoup + lxml strips <script>, <style>, <meta>    │
  │  • Regex normalizes whitespace: r'\s+' → single space       │
  │  • Regex strips non-prose chars: r'[^\w\s.,!?\'"-]'         │
  │                                                              │
  │  Typical reduction: ~60-80% of raw byte count               │
  └──────────────────────┬───────────────────────────────────────┘
                         │  Clean prose text
                         ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  STAGE 2 — Defluffing & Stopword Removal                     │
  │                                                              │
  │  • Lowercases text                                           │
  │  • 7 compiled regex rules replace filler phrases:            │
  │      "best regards" → ""                                     │
  │      "thank you"    → "ty"                                   │
  │      "is equal to"  → "=="                                   │
  │  • NLTK English stopwords removed (179 words)                │
  │                                                              │
  │  Typical reduction: ~30-40% further                          │
  └──────────────────────┬───────────────────────────────────────┘
                         │  Defluffed text
                         ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  STAGE 3 — LLMLingua-2 Token Classification Compression      │
  │                                                              │
  │  Model: microsoft/llmlingua-2-bert-base...                   │
  │                                                              │
  │  • Extractive token classification (keep vs. drop)           │
  │  • Bidirectional encoder evaluates holistic context          │
  │  • Drops highly predictable or low-information tokens        │
  │  • Compresses prompt by 2x-5x without losing meaning         │
  │                                                              │
  │  Typical reduction: ~30-60% further                          │
  └──────────────────────┬───────────────────────────────────────┘
                         │  Filtered text
                         ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  STAGE 4 — Semantic Chunking                                 │
  │                                                              │
  │  Model: all-MiniLM-L6-v2 (22M params)                       │
  │                                                              │
  │  • NLTK sent_tokenize splits into sentences                  │
  │  • Each sentence embedded into 384-dim vector                │
  │  • Adjacent sentences compared by cosine similarity          │
  │  • Similarity < threshold (0.3) → topic boundary → new chunk │
  │  • Complete contexts stay intact across chunk boundaries     │
  │                                                              │
  │  Output: List of semantically coherent text chunks           │
  └──────────────────────────────────────────────────────────────┘
```

---

## Project Structure

```
mail token reducer using mail and gemini API/
│
├── gmail summariser api/               ← Node.js Express server
│   ├── public/
│   │   ├── index.html                  ← Login / Google OAuth page
│   │   └── dashboard.html              ← Results dashboard UI
│   ├── index.js                        ← Express app, routes, DB init
│   ├── package.json
│   ├── .env                            ← Your credentials (git-ignored)
│   └── .env.example                    ← Template with placeholders
│
└── python_service/                     ← Python FastAPI microservice
    ├── main.py                         ← FastAPI app, /process_email route
    ├── requirements.txt
    ├── venv/                           ← Python virtual environment
    └── utils/
        ├── cleaner.py                  ← Stage 1: MIME + HTML sanitization
        ├── defluffer.py                ← Stage 2: Defluffing + stopwords
        ├── llmlingua_filter.py         ← Stage 3: LLMLingua-2 prompt compression
        └── semantic_chunker.py         ← Stage 4: Semantic chunking
```

---

## Tech Stack

| Layer | Technology | Purpose |
|-------|-----------|---------|
| **Frontend** | Vanilla HTML/CSS/JS | Login page & results dashboard |
| **API Gateway** | Node.js 18+, Express 5 | OAuth flow, Gmail API, request routing |
| **Token Pipeline** | Python 3.10+, FastAPI | NLP processing microservice |
| **Database** | MariaDB | Stores OAuth tokens per user |
| **MIME Parsing** | Python `email.parser` | Extracts payloads from raw emails |
| **HTML Sanitization** | BeautifulSoup + lxml | DOM traversal, tag stripping |
| **Stopword Removal** | NLTK 3.9+ | English stopword corpus |
| **Token Compression**| `llmlingua`, `llmlingua-2-bert-base...` | Extractive prompt compression |
| **Semantic Chunking** | Sentence-Transformers, `all-MiniLM-L6-v2` | Sentence embeddings + cosine similarity |
| **ML Runtime** | PyTorch 2.x | Tensor ops for transformer inference |

---

## Prerequisites

- **Node.js** ≥ 18 (required for native `fetch()`)
- **Python** ≥ 3.10
- **MariaDB** (or MySQL) running locally
- **Google Cloud Console** project with:
  - Gmail API enabled
  - OAuth 2.0 Client ID (Web application type)
  - Authorized redirect URI: `http://localhost:3000/oauth2callback`

---

## Setup & Installation

### 1. Clone & configure environment

```bash
cd "gmail summariser api"
cp .env.example .env
# Edit .env with your real Google and DB credentials
```

### 2. Install Node.js dependencies

```bash
cd "gmail summariser api"
npm install
```

### 3. Install Python dependencies

```bash
cd python_service
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

> **Note:** First run will download ~1.2 GB of ML model weights
> (`llmlingua-2` + `all-MiniLM-L6-v2`). Subsequent starts are instant.

### 4. Ensure MariaDB is running

```bash
sudo systemctl start mariadb
# The app auto-creates the database and table on first boot.
```

---

## Running

You need **two terminals**:

### Terminal 1 — Python microservice

```bash
cd python_service
source venv/bin/activate
uvicorn main:app --host 127.0.0.1 --port 8001
```

### Terminal 2 — Node.js API server

```bash
cd "gmail summariser api"
node index.js
```

Then open **http://localhost:3000** in your browser.

---

## API Reference

### `GET /auth`

Redirects the user to Google's OAuth consent screen.

### `GET /oauth2callback`

Handles the Google redirect. Exchanges the authorization code for tokens, stores them in MariaDB, and redirects to `/dashboard.html?userid=<id>`.

### `GET /api/emails/fetch?userid=<id>&count=1&stage1=true&stage2=true&stage3=true&stage4=true&sae_threshold=0.01&similarity_threshold=0.3`

Fetches the user's latest N emails and processes each through the token-reduction pipeline, returning aggregated results.

**Query Parameters (Optional):**
- `userid` (Required): Stored Google ID.
- `count`: Number of emails to fetch (range: `1` - `50`). Default `1`.
- `stage1`: Enable/disable Stage 1 (Clean MIME & HTML). Default `true`.
- `stage2`: Enable/disable Stage 2 (Defluff & Stopwords). Default `true`.
- `stage3`: Enable/disable Stage 3 (LLMLingua-2 prompt compression). Default `true`.
- `stage4`: Enable/disable Stage 4 (Semantic Chunking). Default `true`.
- `compression_rate`: Target compression ratio for Stage 3 (range: `0.1` - `0.9`). Default `0.5`.
- `similarity_threshold`: Topic boundary cutoff for Stage 4 (range: `0.0` - `0.9`). Default `0.3`.

**Response:**
```json
{
  "emails_processed": 1,
  "emails_requested": 1,
  "pipeline_results": {
    "status": "success",
    "stats": {
      "original_chars": 4200,
      "processed_chars": 850,
      "num_chunks": 3,
      "reduction_pct": 79.8
    },
    "chunks": [
      "meeting scheduled tuesday 3pm discuss q3 targets.",
      "budget report attached review friday.",
      "new hire onboarding monday, prepare desk setup."
    ]
  },
  "per_email": [
    {
      "messageId": "18f3a2b1c4d5e6f7",
      "stats": {
        "original_chars": 4200,
        "processed_chars": 850,
        "num_chunks": 3,
        "reduction_pct": 79.8
      },
      "chunks": ["..."]
    }
  ]
}
```

### `POST http://localhost:8001/process_email`

Internal endpoint on the Python microservice. Accepts raw base64url-encoded MIME email and returns processed chunks according to the selected pipeline configuration.

**Request body:**
```json
{
  "raw_email_base64": "TUlNRS1WZXJzaW9uOi...",
  "stage1": true,
  "stage2": true,
  "stage3": true,
  "stage4": true,
  "sae_threshold": 0.01,
  "similarity_threshold": 0.3
}
```

### `POST http://localhost:8001/stage1`
Isolated endpoint for Stage 1. Decodes raw base64 MIME structure and returns sanitized text.
* **Input:** `{"raw_email_base64": "..."}`
* **Output:** `{"text": "..."}`

### `POST http://localhost:8001/stage2`
Isolated endpoint for Stage 2. Applies rules to defluff text and strips NLTK stopwords.
* **Input:** `{"text": "..."}`
* **Output:** `{"text": "..."}`

### `POST http://localhost:8001/stage3`
Isolated endpoint for Stage 3. Compresses text using LLMLingua-2 token classification.
* **Input:** `{"text": "...", "compression_rate": 0.5}`
* **Output:** `{"text": "..."}`

### `POST http://localhost:8001/stage4`
Isolated endpoint for Stage 4. Computes sentence embeddings and returns semantic topic chunks.
* **Input:** `{"text": "...", "similarity_threshold": 0.3}`
* **Output:** `{"chunks": ["...", "..."]}`

---

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Node.js server port |
| `PYTHON_SERVICE_URL` | `http://127.0.0.1:8001` | URL of the Python microservice |
| `CLIENT_ID` | — | Google OAuth2 Client ID |
| `CLIENT_SECRET` | — | Google OAuth2 Client Secret |
| `REDIRECT_URI` | `http://localhost:3000/oauth2callback` | OAuth callback URL |
| `DB_HOST` | `localhost` | MariaDB hostname |
| `DB_USER` | — | MariaDB username |
| `DB_PASSWORD` | — | MariaDB password |
| `DB_NAME` | `gmail_summariser` | MariaDB database name |

---

## How It Works — In Depth

### OAuth2 Flow

1. User clicks **"Connect Google Account"** on the login page.
2. Express redirects to Google's consent screen requesting `gmail.readonly`, `userinfo.profile`, and `userinfo.email` scopes.
3. Google redirects back with an authorization code.
4. The server exchanges it for an `access_token` + `refresh_token`.
5. User profile is fetched, and everything is upserted into the `user_activity` table.
6. User is redirected to the dashboard.

### Email Fetch & Process

1. Dashboard sends `GET /api/emails/fetch?userid=<id>`.
2. Node.js loads stored tokens from MariaDB, creates a per-request OAuth2 client (avoiding concurrency bugs), and calls the Gmail API to download the latest message in raw MIME format.
3. The raw base64url-encoded message is POSTed to the Python microservice.
4. The Python pipeline runs all four stages sequentially.
5. Processed chunks and statistics are returned to the dashboard.

### LLMLingua-2 Token Classification — Why not Entropy or SAE?

Early prompt compression relied on causal LM perplexity (dropping "predictable" tokens) or manual attention heuristics (our legacy SAE filter). Both suffer from objective misalignment and frequently drop critical entities.

We upgraded to **LLMLingua-2**, which reformulates compression as an *extractive token classification* task:
- Utilizes a bidirectional Transformer encoder (BERT-base) to evaluate the full surrounding context simultaneously.
- Trained on a dataset distilled from GPT-4 where the model was explicitly instructed to discard unimportant words without losing crucial information.
- Achieves compression ratios of 2x to 5x while preserving near-original performance on downstream LLM summarization.
- Significantly faster than generative compression models.

### Semantic Chunking — Why Not Fixed-Size?

Fixed-size chunking (e.g., 1000 chars) inevitably splits thoughts mid-sentence. Semantic chunking measures the **cosine similarity** between adjacent sentence embeddings. When similarity drops below a threshold (default: 0.3), a topic boundary is detected:

```
Sentence 1: "Meeting at 3pm Tuesday."          ─┐
Sentence 2: "Discuss Q3 revenue targets."       ─┤ sim=0.72 → same chunk
Sentence 3: "Budget report is attached."        ─┘ sim=0.15 → NEW CHUNK
Sentence 4: "Please review before Friday."      ─┐ sim=0.68 → same chunk
```

This ensures complete contexts stay intact, minimizing the total number of chunks needed.

---

## Additions for MailBrief integration

- `POST /compress_text`: compress already-extracted plain text (`{text, defluff, llmlingua, compression_rate}`); used by MailBrief. `GET /health` for liveness.
- Negations (`not`, `cannot`, `don't`…) and digits are always kept by LLMLingua-2 (`force_tokens`, `force_reserve_digit`), and the stopword stage keeps negations, so compression can't flip an email's meaning.
- `LLMLINGUA_DEVICE=auto|cpu|cuda` (default `auto`: GPU when available).
- Routes are plain `def`, so FastAPI runs the CPU-heavy model work in its threadpool instead of blocking the event loop.
- Throughput benchmark: `python token-reducer/benchmarks/throughput.py` (synthetic emails; results in the root README).
