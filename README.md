# Email AI Services

Two email microservices built during my internship, connected into one pipeline:

| Service | Stack | Role |
|---|---|---|
| [`mailbrief/`](mailbrief) | Node.js, **Express**, React + Vite | Gmail summarizer: OAuth, parallel fetching, **rate-limit-aware model routing**, bounded-concurrency workers |
| [`token-reducer/`](token-reducer) | Python, **FastAPI**, LLMLingua-2, sentence-transformers | NLP token-reduction service: MIME/HTML cleaning, filler removal, LLMLingua-2 compression, semantic chunking |

## Pipeline

```
            ┌───────────────── MailBrief (Express :8000) ─────────────────┐
 Gmail API ─┤ fetch inbox, 10 in parallel → strip replies/links/footers   │
            │                    │                                        │
            │                    ▼  POST /compress_text (4 in parallel)   │
            │        ┌─ Token Reducer (FastAPI :8001) ─┐                  │
            │        │ LLMLingua-2: drop low-info       │                  │
            │        │ tokens, keep negations & numbers │                  │
            │        └──────────────────────────────────┘                  │
            │                    │                                        │
            │                    ▼  batches of 5, 2 batches in parallel   │
            │  Gemma: gemma-4-31b-it ─(≥10 calls/min)→ gemma-4-26b-a4b-it │
            └──────────────────── summaries, priority, action items ──────┘
```

If the Token Reducer is down, MailBrief falls back to its original behaviour (first 800 characters of each email).

## Highlights

- **Rate-limit-aware model routing:** a 60-second sliding window counts calls to `gemma-4-31b-it`. At 10 or more, requests route to `gemma-4-26b-a4b-it`, with per-model fallback on errors.
- **Bounded-concurrency workers:** a small `mapLimit` pool (`Promise.race` + `Promise.all`) keeps exactly N tasks in flight. 10 Gmail fetches, 4 compressions, 2 summarization batches. Unlimited parallelism would hit free-tier 429s.
- **Full-email compression instead of truncation:** previously each email was cut at 800 chars. Now the whole email is compressed, so long emails are no longer cut off.
- **Meaning-safe compression:** LLMLingua-2 is forced to keep negations (`not`, `cannot`, `don't`…) and digits. Without this, *"do not send the invoice"* compressed to *"send invoice"*.

## Results

Measured on synthetic test emails (not real inbox data), LLMLingua-2 at rate 0.5:

| | Before | After |
|---|---|---|
| Characters sent to Gemma | 1,303 (full) / 1,126 (800-char cut) | 729 (**~44% smaller** than full) |
| Content coverage of long emails | first 800 chars only | whole email |
| Added latency | none | ~0.2–0.5 s per email on CPU |

Real-inbox token numbers come from `GET /api/benchmark?count=50` (see [`mailbrief/README.md`](mailbrief/README.md#measuring-it)).

## Run it

```bash
# 1. Token Reducer (Python 3.12; first start downloads the NLP models, several hundred MB)
cd token-reducer/python_service
uv venv --python 3.12 && uv pip install -r requirements.txt
.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8001

# 2. MailBrief backend (needs credentials.json from Google Cloud, see mailbrief/README.md)
cd mailbrief
npm install && cp .env.example .env    # add GEMINI_API_KEY
npm run server                          # :8000

# 3. MailBrief frontend
npm run dev                             # http://localhost:3000
```

`token-reducer/mail_gateway/` is the token reducer's original standalone Express gateway (Gmail + Outlook OAuth, MariaDB token store). It isn't needed for MailBrief.
