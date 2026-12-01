"""
cleaner.py – MIME unpacking and HTML sanitization.

Extracts the plain-text payload from a raw MIME email, stripping all HTML
markup, CSS, scripts, and tracking pixels before returning clean prose.
"""

import email
import re
from email.policy import default

from bs4 import BeautifulSoup

# Tags that contribute zero readable content and inflate token counts.
_JUNK_TAGS = ["script", "style", "meta", "noscript", "head"]

# Compiled regex patterns applied after HTML extraction.
_RE_WHITESPACE = re.compile(r"\s+")
# Keeps characters that carry meaning in emails: times (3:30), dates (12/05),
# addresses (@), money ($, ₹), percentages and simple punctuation.
_RE_NON_PROSE = re.compile(r"[^\w\s.,!?'\"\-:/@$₹%&+#()]")


# ─── Public API ───────────────────────────────────────────────────────────────

def extract_text_from_mime(raw_email_bytes: bytes) -> tuple[str, dict]:
    """
    Traverses a raw MIME message and returns a tuple of (sanitized plain text, metadata).

    Prefers the HTML part (richer structure for sanitisation) and falls back
    to the plaintext part when HTML is absent.
    """
    msg = email.message_from_bytes(raw_email_bytes, policy=default)
    metadata = {
        "subject": str(msg.get("Subject", "")),
        "sender": str(msg.get("From", "")),
        "date": str(msg.get("Date", ""))
    }

    text_parts: list[str] = []
    html_parts: list[str] = []

    for part in msg.walk():
        # Skip attachments; get_content_disposition() can return None
        if str(part.get_content_disposition()) == "attachment":
            continue

        payload = part.get_payload(decode=True)
        if not payload:
            continue

        charset = part.get_content_charset() or "utf-8"
        decoded = payload.decode(charset, errors="ignore")
        content_type = part.get_content_type()

        if content_type == "text/html":
            html_parts.append(decoded)
        elif content_type == "text/plain":
            text_parts.append(decoded)

    if html_parts:
        return _sanitize_html("\n".join(html_parts)), metadata
    if text_parts:
        return _normalize_text("\n".join(text_parts)), metadata
    return "", metadata


def extract_raw_text_from_mime_without_sanitization(raw_email_bytes: bytes) -> tuple[str, dict]:
    """
    Traverses a raw MIME message and extracts raw text contents (HTML or plain text)
    without performing HTML sanitization or character normalization.
    Returns (text, metadata).
    """
    msg = email.message_from_bytes(raw_email_bytes, policy=default)
    metadata = {
        "subject": str(msg.get("Subject", "")),
        "sender": str(msg.get("From", "")),
        "date": str(msg.get("Date", ""))
    }

    text_parts: list[str] = []
    for part in msg.walk():
        if part.get_content_maintype() == "multipart":
            continue
        # Skip attachments
        if str(part.get_content_disposition()) == "attachment":
            continue

        payload = part.get_payload(decode=True)
        if not payload:
            continue

        charset = part.get_content_charset() or "utf-8"
        text_parts.append(payload.decode(charset, errors="ignore"))

    text = "\n".join(text_parts) if text_parts else raw_email_bytes.decode('utf-8', errors='ignore')
    return text, metadata



# ─── Private Helpers ──────────────────────────────────────────────────────────

def _sanitize_html(html: str) -> str:
    """Strips all non-content DOM elements then returns normalized text."""
    soup = BeautifulSoup(html, "lxml")
    for tag in soup(_JUNK_TAGS):
        tag.decompose()
    return _normalize_text(soup.get_text(separator=" "))


def _normalize_text(text: str) -> str:
    """Collapses whitespace and removes non-prose characters."""
    text = _RE_WHITESPACE.sub(" ", text)
    text = _RE_NON_PROSE.sub("", text)
    return text.strip()
