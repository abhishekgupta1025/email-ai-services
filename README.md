# Email AI Services

Two email microservices built during my internship, connected into one pipeline:

| Service | Stack | Role |
|---|---|---|
| [`mailbrief/`](mailbrief) | Node.js, **Express**, React + Vite | Gmail summarizer: OAuth, parallel fetching, **rate-limit-aware model routing**, **concurrent background compression workers** |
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
- **Concurrent background workers:** as soon as the inbox is fetched, every email is queued for compression and a pool of 4 workers drains the queue in the background while the user reads the list. Results are cached per email as promises, so a summarize request either finds the work done or awaits the job already running, never duplicating it. Status at `GET /api/workers`.
- **Bounded concurrency everywhere:** a `mapLimit` pool (`Promise.race` + `Promise.all`) keeps exactly N tasks in flight: 10 Gmail fetches, 2 summarization batches. Unlimited parallelism would hit free-tier 429s. The worker count (4) was chosen by benchmark (below).
- **Full-email compression instead of truncation:** previously each email was cut at 800 chars. Now the whole email is compressed, so long emails are no longer cut off.
- **Meaning-safe compression:** LLMLingua-2 is forced to keep negations (`not`, `cannot`, `don't`…) and digits. Without this, *"do not send the invoice"* compressed to *"send invoice"*.

## Results

All measured on synthetic test emails (not real inbox data), LLMLingua-2 at rate 0.5, CPU.

**Compression throughput** (`python token-reducer/benchmarks/throughput.py`, 60 emails, avg 730 chars):

| Concurrent requests | Emails/s | p50 latency | Size reduction |
|---|---|---|---|
| 1 | 3.2 | 311 ms | 59.8% |
| 2 | 3.2 | 636 ms | 59.8% |
| **4** | **4.1** | 968 ms | 59.8% |
| 8 | 3.6 | 2,279 ms | 59.8% |

4 workers gives the best throughput (+28% over sequential); beyond that the CPU-bound model just queues. On a CUDA GPU (`LLMLINGUA_DEVICE=auto` picks it up) throughput should be far higher; not yet measured.

**Background workers:** a repeat summarize of already-prefetched emails spends **0 ms** on compression (vs ~500 ms cold for 2 emails).

**Two hand-written test emails** (negations, money, times):

| | Before | After |
|---|---|---|
| Characters sent to Gemma | 1,303 (full) / 1,126 (800-char cut) | 729 (**~44% smaller** than full) |
| Content coverage of long emails | first 800 chars only | whole email |
| Added latency | none | ~0.3 s per email on CPU, hidden by background prefetch |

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
