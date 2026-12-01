# Architecture — Mail Token Reducer

Complete technical architecture covering every service, data flow, and ML model in the system.

---

## 1. High-Level System Architecture

```mermaid
graph TB
    subgraph Browser["🌐 User's Browser"]
        LOGIN["index.html<br/>Login Page"]
        DASH["dashboard.html<br/>Results Dashboard"]
    end

    subgraph NodeJS["⬢ Node.js Express Server :3000"]
        AUTH["/auth<br/>OAuth2 Redirect"]
        CALLBACK["/oauth2callback<br/>Token Exchange"]
        FETCH["/api/emails/fetch<br/>Gmail Fetch + Proxy"]
        STATIC["express.static<br/>Serves HTML/CSS/JS"]
    end

    subgraph DB["🗄️ MariaDB"]
        TABLE["user_activity<br/>userid, email,<br/>access_token,<br/>refresh_token,<br/>scope, expiry_date"]
    end

    subgraph Google["☁️ Google Cloud"]
        GAUTH["OAuth2 Consent<br/>Screen"]
        GMAIL["Gmail API v1<br/>messages.get(raw)"]
        UINFO["UserInfo API v2<br/>profile + email"]
    end

    subgraph Python["🐍 Python FastAPI :8001"]
        PROCESS["/process_email<br/>Pipeline Orchestrator"]
        S1["Stage 1<br/>MIME + HTML"]
        S2["Stage 2<br/>Defluff + Stopwords"]
        S3["Stage 3<br/>SAE Filter"]
        S4["Stage 4<br/>Semantic Chunk"]
    end

    LOGIN -->|"Click: Connect Account"| AUTH
    AUTH -->|"302 Redirect"| GAUTH
    GAUTH -->|"302 + auth code"| CALLBACK
    CALLBACK -->|"Exchange code"| GAUTH
    CALLBACK -->|"Fetch profile"| UINFO
    CALLBACK -->|"UPSERT tokens"| TABLE
    CALLBACK -->|"302 → /dashboard"| DASH

    DASH -->|"GET /api/emails/fetch"| FETCH
    FETCH -->|"SELECT tokens"| TABLE
    FETCH -->|"messages.list + get(raw)"| GMAIL
    FETCH -->|"POST raw_email_base64"| PROCESS

    PROCESS --> S1 --> S2 --> S3 --> S4
    S4 -->|"chunks + stats"| FETCH
    FETCH -->|"JSON response"| DASH

    STATIC -.->|"serves"| LOGIN
    STATIC -.->|"serves"| DASH
```

---

## 2. OAuth2 Authentication Flow

```mermaid
sequenceDiagram
    actor User
    participant Browser
    participant Node as Node.js :3000
    participant Google as Google OAuth2
    participant DB as MariaDB

    User->>Browser: Clicks "Connect Google Account"
    Browser->>Node: GET /auth
    Node->>Node: createOAuthClient()
    Node->>Node: generateAuthUrl(offline, consent)
    Node-->>Browser: 302 → Google consent URL

    Browser->>Google: User grants permission
    Google-->>Browser: 302 → /oauth2callback?code=AUTH_CODE

    Browser->>Node: GET /oauth2callback?code=AUTH_CODE
    Node->>Node: createOAuthClient()
    Node->>Google: getToken(AUTH_CODE)
    Google-->>Node: { access_token, refresh_token, expiry_date }

    Node->>Google: userinfo.get()
    Google-->>Node: { id, email }

    Node->>DB: UPSERT user_activity (id, email, tokens...)
    DB-->>Node: OK

    Node-->>Browser: 302 → /dashboard.html?userid=USER_ID
    Browser->>User: Dashboard loaded
```

---

## 3. Email Fetch & Process Lifecycle

```mermaid
sequenceDiagram
    actor User
    participant Dashboard
    participant Node as Node.js :3000
    participant DB as MariaDB
    participant Gmail as Gmail API
    participant Py as Python :8001

    User->>Dashboard: Clicks "Fetch & Optimise"
    Dashboard->>Dashboard: Read stage checkboxes + thresholds
    Dashboard->>Node: GET /api/emails/fetch?userid=XYZ&stage1=true&...
    
    Node->>DB: SELECT access_token, refresh_token WHERE userid='XYZ'
    DB-->>Node: { access_token, refresh_token }

    Node->>Node: createOAuthClient({ access_token, refresh_token })
    Node->>Gmail: messages.list(userId='me', maxResults=1)
    Gmail-->>Node: { messages: [{ id: 'MSG_ID' }] }

    Node->>Gmail: messages.get(id='MSG_ID', format='raw')
    Gmail-->>Node: { raw: 'base64url_encoded_MIME...' }

    Node->>Py: POST /process_email { raw_email_base64, stage1, stage2... }

    Note over Py: Pipeline runs enabled stages sequentially

    Py-->>Node: { status, stats, chunks }
    Node-->>Dashboard: { messageId, pipeline_results }

    Dashboard->>Dashboard: renderResults()
    Dashboard->>Dashboard: animateCount() for stats
    Dashboard->>User: Shows chunks + token savings
```

---

## 4. Token Reduction Pipeline (Internal)

```mermaid
flowchart TD
    INPUT["📨 Raw Email<br/>(base64url MIME)"] --> DECODE

    subgraph STAGE1["Stage 1 — MIME Unpack & HTML Sanitize"]
        DECODE["base64url decode<br/>→ raw bytes"]
        MIME["email.parser<br/>walk() MIME tree"]
        SKIP{"Is attachment?"}
        HTML{"Is text/html?"}
        PLAIN["Collect text/plain"]
        BS4["BeautifulSoup + lxml<br/>Remove script, style,<br/>meta, noscript, head"]
        REGEX["Regex normalize<br/>\\s+ → space<br/>Strip non-prose chars"]

        DECODE --> MIME
        MIME --> SKIP
        SKIP -->|"Yes"| MIME
        SKIP -->|"No"| HTML
        HTML -->|"Yes"| BS4
        HTML -->|"No"| PLAIN
        BS4 --> REGEX
        PLAIN --> REGEX
    end

    REGEX --> DEFLUFF_IN

    subgraph STAGE2["Stage 2 — Defluffing & Stopwording"]
        DEFLUFF_IN["Clean text input"]
        LOWER["Lowercase all text"]
        RULES["7 compiled regex rules<br/>Remove signatures, hedges<br/>Compress booleans"]
        STOP["NLTK stopword removal<br/>(179 English words)"]

        DEFLUFF_IN --> LOWER --> RULES --> STOP
    end

    STOP --> SAE_IN

    subgraph STAGE3["Stage 3 — SAE Filtering"]
        SAE_IN["Defluffed text"]
        TOKENIZE["WordPiece tokenization<br/>(max 512 tokens)"]
        FORWARD["DistilBERT forward pass<br/>output_attentions=True"]
        ATTN["Extract last-layer attention<br/>Average across 12 heads"]
        CLS["CLS→token attention scores"]
        THRESH{"score > 0.01?"}
        KEEP["Keep token"]
        DROP["Drop token"]
        REJOIN["Re-join ## subwords"]

        SAE_IN --> TOKENIZE --> FORWARD --> ATTN --> CLS --> THRESH
        THRESH -->|"Yes"| KEEP
        THRESH -->|"No"| DROP
        KEEP --> REJOIN
    end

    REJOIN --> CHUNK_IN

    subgraph STAGE4["Stage 4 — Semantic Chunking"]
        CHUNK_IN["Filtered text"]
        SENT["NLTK sent_tokenize<br/>Split into sentences"]
        EMBED["all-MiniLM-L6-v2<br/>Embed each sentence<br/>(384-dim vectors)"]
        COS{"Cosine similarity<br/>with previous ≥ 0.3?"}
        SAME["Add to current chunk"]
        NEW["Start new chunk"]

        CHUNK_IN --> SENT --> EMBED --> COS
        COS -->|"Yes"| SAME
        COS -->|"No"| NEW
        SAME --> COS
    end

    NEW --> OUTPUT
    SAME --> OUTPUT
    OUTPUT["✅ List of semantic chunks<br/>+ reduction stats"]
```

---

## 5. Data Model

```mermaid
erDiagram
    USER_ACTIVITY {
        int id PK "AUTO_INCREMENT"
        varchar userid UK "Google User ID (255)"
        varchar email "Google email (255)"
        text access_token "OAuth2 access token"
        text refresh_token "OAuth2 refresh token (nullable)"
        text scope "Granted OAuth scopes"
        datetime expiry_date "Token expiry (nullable)"
        datetime dateTime "Last auth timestamp"
    }
```

**Key constraints:**
- `userid` is `UNIQUE` — the `UPSERT` query uses `ON DUPLICATE KEY UPDATE` to refresh tokens on re-authentication without creating duplicate rows.
- `refresh_token` uses `COALESCE` in the upsert to preserve the existing refresh token if Google doesn't return a new one (happens on repeat OAuth without `prompt: consent`).

---

## 6. ML Models Used

| Model | Parameters | Size on Disk | Purpose | Library |
|-------|-----------|-------------|---------|---------|
| `distilbert-base-uncased` | 66 M | ~268 MB | Token-level attention scoring for SAE filtering | HuggingFace Transformers |
| `all-MiniLM-L6-v2` | 22 M | ~80 MB | Sentence embedding for semantic chunking | Sentence-Transformers |

> [!NOTE]
> Both models are loaded once at FastAPI startup and held in memory. First boot downloads weights from HuggingFace Hub (~400 MB total). Subsequent starts load from the local cache instantly.

### Why DistilBERT for SAE Filtering?

```mermaid
flowchart LR
    subgraph Traditional["Traditional SAE"]
        A["Input tokens"] --> B["Encoder"]
        B --> C["Sparse bottleneck<br/>(learned sparsity)"]
        C --> D["Decoder"]
        D --> E["Reconstructed tokens"]
        C -.->|"Zero-valued activations<br/>= low-value tokens"| F["Dropped"]
    end

    subgraph Ours["Our Approximation"]
        G["Input tokens"] --> H["DistilBERT<br/>(pre-trained)"]
        H --> I["CLS attention scores<br/>(natural sparsity)"]
        I -.->|"Low attention<br/>= low-value tokens"| J["Dropped"]
        I -->|"High attention"| K["Kept"]
    end
```

The key insight: **CLS attention in a bidirectional transformer is naturally sparse** — the model learns to attend strongly only to semantically important tokens. This produces a similar filtering effect to a trained SAE without requiring custom training data or a separate autoencoder architecture.

---

## 7. Service Communication

```mermaid
flowchart LR
    subgraph NET["Network Boundaries"]
        direction TB
        A["Browser<br/>:3000 (static)"] -->|"HTTP GET"| B["Node.js<br/>:3000"]
        B -->|"HTTPS"| C["Google APIs<br/>(external)"]
        B -->|"MySQL protocol<br/>:3306"| D["MariaDB"]
        B -->|"HTTP POST<br/>:8001"| E["Python FastAPI"]
    end

    style A fill:#1e293b,stroke:#8b5cf6,color:#f8fafc
    style B fill:#1e293b,stroke:#3b82f6,color:#f8fafc
    style C fill:#1e293b,stroke:#10b981,color:#f8fafc
    style D fill:#1e293b,stroke:#f59e0b,color:#f8fafc
    style E fill:#1e293b,stroke:#ef4444,color:#f8fafc
```

| From | To | Protocol | Port | Auth |
|------|----|----------|------|------|
| Browser | Node.js | HTTP | 3000 | None (same-origin) |
| Node.js | Google OAuth2 | HTTPS | 443 | Client ID + Secret |
| Node.js | Gmail API | HTTPS | 443 | OAuth2 Bearer Token |
| Node.js | MariaDB | MySQL | 3306 | Username + Password |
| Node.js | Python FastAPI | HTTP | 8001 | None (localhost) |

> [!IMPORTANT]
> The Python service runs on `127.0.0.1:8001` with **no authentication**. In production, you should either place it behind a reverse proxy with auth headers or use an internal network.

---

## 8. Error Handling & Fallbacks

```mermaid
flowchart TD
    A["Request arrives"] --> B{"Node.js<br/>errors?"}
    B -->|"No OAuth code"| C["400: Auth code missing"]
    B -->|"User not in DB"| D["404: User not found"]
    B -->|"Gmail API fail"| E["500: Failed to fetch"]
    B -->|"Python service down"| F["500: Python service error"]
    B -->|"All OK"| G["200: JSON response"]

    H["Python pipeline"] --> I{"Stage failures?"}
    I -->|"Empty email body"| J["Returns empty chunks []"]
    I -->|"SAE removes all tokens"| K["Falls back to original text"]
    I -->|"sent_tokenize returns []"| L["Returns [original_text]"]
    I -->|"Unhandled exception"| M["500: HTTPException with detail"]
```

---

## 9. Modular Pipeline & Isolated Stage APIs

To support interactive testing, debugging, and granularity, the pipeline can be executed selectively or in isolated steps.

### A. Modular Configuration
The `/process_email` API on Python accepts flags representing active stages:
* `stage1` (bool): Clean MIME and HTML. If disabled, fallback text extraction [extract_raw_text_from_mime_without_sanitization](python_service/utils/cleaner.py) is executed instead of sanitization to retrieve the raw text payload.
* `stage2` (bool): Defluff and stopword removal.
* `stage3` (bool): SAE token-level attention filtering.
* `stage4` (bool): Semantic chunking. If disabled, returns a single text chunk.
* `sae_threshold` (float): Configures CLS-attention filter sensitivity.
* `similarity_threshold` (float): Configures sentence-level embedding split bounds.

### B. Isolated Testing Endpoints
The Python microservice exposes standalone micro-APIs for each individual phase:
1. `POST /stage1`: Input raw email base64 $\rightarrow$ Output cleaned string.
2. `POST /stage2`: Input string $\rightarrow$ Output defluffed string.
3. `POST /stage3`: Input string + threshold $\rightarrow$ Output filtered string.
4. `POST /stage4`: Input string + similarity threshold $\rightarrow$ Output array of chunks.
