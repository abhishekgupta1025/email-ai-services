# ✉️ MailBrief — AI Email Summarizer

**MailBrief** is a sleek, AI-powered email summarizer that connects to your Gmail account and delivers concise summaries with priority levels, key points, and action items — all at a glance.

![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=node.js&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)
![Biome](https://img.shields.io/badge/Biome-Toolchain-60A5FA?logo=biome&logoColor=white)

---

## ✨ Features

- **Gmail Integration** — Connect your Gmail account via OAuth 2.0 and retrieve emails dynamically.
- **Concurrent Loaders** — Fetch raw emails (up to 10 concurrently) and process AI summaries (up to 5 concurrently) in parallel to speed up rendering by up to 10x.
- **Secure Server-Side AI Proxy** — Calls to the Gemini API are proxied through Node.js to keep API keys hidden from the client browser and prevent key interception.
- **Structured JSON Schema Outputs** — Uses Gemini's native structured schemas to force JSON compliance, with robust text-bracket parser fallbacks.
- **Visual Snippet Fallbacks** — Seamlessly drops back to showing local email snippets tagged with "Snippet (AI Offline)" if no API keys are configured.
- **In-App Email Detail Modal** — Open a glassmorphic reader overlays to view original email bodies inside the app.
- **Persistent checklists** — Action checkboxes stay saved in `localStorage` across refreshes.
- **Responsive Dark UI** — Vibrant dark gradients with smooth micro-animations.

---

## 🛠 Tech Stack

| Layer      | Technology                          |
|------------|-------------------------------------|
| Frontend   | React 18, Vite 6, Lucide Icons      |
| Backend    | Node.js, Express                    |
| Toolchain  | Biome (Format & Lint)               |
| APIs       | Gmail API (Google), Gemini API      |
| Auth       | OAuth 2.0 (Google)                  |
| Styling    | Vanilla CSS (dark theme, glassmorphism) |

---

## 📋 Prerequisites

- **Node.js** v20.6 or higher (supports native `.env` loading)
- **Google Cloud Project** with the Gmail API enabled
- **OAuth 2.0 Credentials** (`credentials.json`) saved in the project root
- **Gemini API Key** *(optional)* — loaded via `.env` or input through the UI header.

---

## 🚀 Getting Started

### 1. Clone & Install Dependencies

```bash
git clone <your-repo-url>
cd email-ai-services/mailbrief
npm install
```

### 2. Configure Your Environment

Copy `.env.example` to `.env` and fill in your key:

```bash
cp .env.example .env
```

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | none | Gemini API key (can also be entered in the UI) |
| `TOKEN_REDUCER_URL` | `http://127.0.0.1:8001` | Python Token Reducer service |
| `COMPRESSION` | `on` | `off` = legacy 800-char cut, no compression |
| `COMPRESSION_RATE` | `0.5` | Fraction of tokens LLMLingua-2 keeps |
| `COMPRESSION_WORKERS` | `4` | Background compression workers (4 was fastest in benchmarks) |
| `COMPRESSION_DEFLUFF` | `off` | Also strip filler/stopwords (more savings, less readable) |
| `TOKEN_COUNT_MODEL` | `gemma-4-31b-it` | Tokenizer used by `/api/benchmark` |
| `SAVE_LOGS` | `false` | Save prompts/responses to `input/`, `output/` (real email content) |

### 3. Set Up Google OAuth Credentials

1. Go to the [Google Cloud Console](https://console.cloud.google.com/).
2. Enable the **Gmail API** under *APIs & Services → Library*.
3. Create an **OAuth Client ID** (Desktop Application) under *Credentials*.
4. Download the credentials and save the file as `credentials.json` in the root folder.

### 4. Run the Application

Open **two terminals**:

**Terminal 1 — Backend (Express):**
```bash
npm run server
```

**Terminal 2 — Frontend (Vite):**
```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to view the application.

---

## ⚙️ Configuration

### Gemini API Key Options

MailBrief is built to keep your credentials secure:
1. **Server Option (Recommended)**: Set `GEMINI_API_KEY` in the server's `.env` file. The frontend client never sees the key.
2. **Client Option**: Enter the key in the top-right settings drawer in the UI. It is passed via a secure request header (`x-gemini-key`) on each summarization request instead of being permanently stored or queried on Google endpoints client-side.

### AI Model Routing & Fallback

MailBrief uses the highly capable Gemma models for email analysis. To manage API usage and rate limits, it dynamically routes requests based on recent call volume:
* **Primary Model**: `gemma-4-31b-it` is used for all standard requests.
* **Rate-Limit Shifter**: If 10 or more requests are made to `gemma-4-31b-it` within a single minute, the system automatically redirects incoming requests to `gemma-4-26b-a4b-it` to prevent rate limit failures.

---

## 📁 Project Structure

```
Mail Summary/
├── credentials.json       # Google OAuth credentials (not committed)
├── token.json             # Saved Gmail OAuth tokens (auto-generated)
├── biome.json             # Biome formatter & linter configuration
├── .env                   # Environment variable mappings
├── package.json           # Dependencies and scripts
├── server.js              # Express backend with parallel processing & Gemini proxy
├── src/
│   ├── main.jsx           # React mounting
│   ├── App.jsx            # Core state manager
│   ├── App.css            # Stylesheets
│   └── components/        # Modular view components
│       ├── Header.jsx
│       ├── SettingsDrawer.jsx
│       ├── InputView.jsx
│       ├── SummariesView.jsx
│       └── EmailDetailModal.jsx
```

---

## 🗜️ Token Reducer Integration

Before summarizing, every email body is sent to the Python **Token Reducer** service (`../token-reducer/python_service`), which compresses it with LLMLingua-2:

```
Gmail fetch (10 parallel)
  → strip quoted replies, links, footers
  → POST /compress_text (FastAPI, LLMLingua-2, 4 parallel)
  → batches of 5 emails, 2 batches in parallel
  → Gemma (gemma-4-31b-it, switches to gemma-4-26b-a4b-it at 10 calls/min)
```

- **Before:** each email was cut to its first 800 characters, so the end of long emails was never seen.
- **Now:** the whole email is compressed, so nothing is cut off and fewer tokens are sent.
- **Background workers:** `/api/emails` queues every fetched email for compression right away; a pool of 4 workers (`COMPRESSION_WORKERS`) compresses them in the background while you read the inbox. `/api/summarize` reuses the finished (or in-flight) result per email. Status: `GET /api/workers`.
- **Fallback:** if the service is down (checked once per request), MailBrief uses the old 800-char cut automatically.
- **Negations, numbers and times are always kept** (`not`, `cannot`, `₹52,500`, `3:30 PM`) so compression doesn't flip an email's meaning.

### Measuring it

With both services running and Gmail connected:

```bash
curl -s "http://localhost:8000/api/benchmark?count=50" | python3 -m json.tool
```

This returns only aggregate numbers (never email content): average tokens per email for the full email, the legacy cut and the compressed version; % reduction; how many emails the legacy cut truncated; and compression latency.

---

## 📡 API Endpoints

Served on `http://localhost:8000` (or `PORT` in `.env`).

| Method | Endpoint              | Description                                       |
|--------|-----------------------|---------------------------------------------------|
| GET    | `/api/auth/status`    | Check if user is authenticated                    |
| GET    | `/api/auth/url`       | Get Google OAuth consent screen URL               |
| GET    | `/oauth2callback`     | Handle OAuth redirection callback from Google     |
| POST   | `/api/auth/logout`    | Clear saved Gmail credentials and log out         |
| GET    | `/api/emails`         | Fetch emails in parallel from Gmail (max results) |
| POST   | `/api/summarize`      | Compress (via Token Reducer) and summarize emails in parallel |
| GET    | `/api/workers`        | Background compression worker pool status |
| GET    | `/api/benchmark?count=50` | Compare tokens per email: legacy 800-char cut vs compressed full email |

---

## 🧪 Scripts

| Script           | Command                     | Description                               |
|------------------|-----------------------------|-------------------------------------------|
| `npm run dev`    | `vite`                      | Start React client dev server             |
| `npm run server` | `node server.js`            | Start Express backend dev server          |
| `npm run lint`   | `biome check .`             | Runs Biome linting and import sorting     |
| `npm run format` | `biome format --write .`    | Auto-formats code with Biome              |
| `npm run build`  | `vite build`                | Compiles React client for production      |

---

## 🔒 Security Notes

- **Git Exclusions**: Make sure `token.json`, `credentials.json`, and `.env` are added to your `.gitignore`.
- **API Keys**: Direct client-side requests to Google's API are deprecated. All AI endpoints are proxied securely through Node.js.
