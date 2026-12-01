"""
Throughput benchmark for the Token Reducer's /compress_text endpoint.

Sends a fixed set of synthetic emails (generated below, no real data) at
different concurrency levels and reports emails/second, latency percentiles
and the average size reduction.

    # terminal 1
    cd token-reducer/python_service && .venv/bin/uvicorn main:app --port 8001
    # terminal 2
    python token-reducer/benchmarks/throughput.py [--emails 60] [--levels 1,2,4,8]

Standard library only.
"""

import argparse
import json
import random
import statistics
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

URL = "http://127.0.0.1:8001/compress_text"

OPENERS = [
    "Hi team, I hope this email finds you well.",
    "Hello everyone, quick update on the points below.",
    "Dear all, following up on yesterday's discussion.",
]
BODY = [
    "The quarterly review has moved from Wednesday to Thursday at 11:00 AM in room B.",
    "Please do not share the draft pricing with the client until legal approves it.",
    "The invoice of ₹45,000 must be revised to ₹52,500 after the scope change.",
    "We cannot start the migration before the database backup completes on Friday.",
    "Attendance is mandatory for all team leads; send a delegate if you cannot attend.",
    "The vendor contract renewals are due in January and need budget sign-off.",
    "Our onboarding flow saw an 18% drop-off at the payment step last week.",
    "Kindly update the shared tracker with your status by 5:30 PM today.",
    "The new hire will join on Monday; please make sure their laptop is ready.",
    "Server costs rose 12% this month, mainly from unused staging instances.",
    "The client asked whether we can deliver the dashboard two weeks earlier.",
    "Remember that the office will remain closed on the 15th for maintenance.",
]
CLOSERS = [
    "Please let me know if you have any questions. Best regards, Operations",
    "Feel free to reach out if anything is unclear. Thanks, Project Office",
    "Thank you, Finance Team",
]


def make_emails(n, seed=7):
    rng = random.Random(seed)
    emails = []
    for _ in range(n):
        k = rng.randint(3, 14)  # ~300 to ~1,400 characters
        parts = [rng.choice(OPENERS)] + rng.sample(BODY, min(k, len(BODY))) + [rng.choice(CLOSERS)]
        emails.append(" ".join(parts))
    return emails


def compress(text):
    req = urllib.request.Request(
        URL, json.dumps({"text": text}).encode(), {"Content-Type": "application/json"}
    )
    t = time.perf_counter()
    data = json.load(urllib.request.urlopen(req, timeout=120))
    return time.perf_counter() - t, data["original_chars"], data["compressed_chars"]


def pct(values, p):
    values = sorted(values)
    return values[max(0, min(len(values) - 1, round(p / 100 * (len(values) - 1))))]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--emails", type=int, default=60)
    ap.add_argument("--levels", default="1,2,4,8")
    a = ap.parse_args()

    emails = make_emails(a.emails)
    compress(emails[0])  # warm-up: first call loads model weights into caches

    print(f"{a.emails} synthetic emails, avg {statistics.mean(map(len, emails)):.0f} chars\n")
    print(f"{'concurrency':>11}{'emails/s':>10}{'p50 ms':>9}{'p95 ms':>9}{'reduction':>11}")
    for level in [int(x) for x in a.levels.split(",")]:
        t0 = time.perf_counter()
        with ThreadPoolExecutor(max_workers=level) as pool:
            results = list(pool.map(compress, emails))
        wall = time.perf_counter() - t0
        lat = [r[0] * 1000 for r in results]
        orig = sum(r[1] for r in results)
        comp = sum(r[2] for r in results)
        print(f"{level:>11}{len(emails) / wall:>10.1f}{pct(lat, 50):>9.0f}{pct(lat, 95):>9.0f}"
              f"{(1 - comp / orig) * 100:>10.1f}%")


if __name__ == "__main__":
    main()
