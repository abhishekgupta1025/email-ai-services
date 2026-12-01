"""
defluffer.py – Rule-based text defluffing and NLTK stopword removal.

Removes corporate filler phrases, normalizes common boolean expressions into
compact symbols, then strips NLTK English stopwords to reduce token count.
"""

import re

import nltk
from nltk.corpus import stopwords

# ─── NLTK Setup ───────────────────────────────────────────────────────────────

def _load_stopwords() -> frozenset[str]:
    """Downloads stopwords if absent, then returns them as an immutable set."""
    try:
        return frozenset(stopwords.words("english"))
    except LookupError:
        nltk.download("stopwords", quiet=True)
        return frozenset(stopwords.words("english"))


# Words that NLTK lists as stopwords but that carry meaning for summarization.
# Dropping them flips intent: "do not send the invoice" -> "send invoice".
_KEEP_WORDS = frozenset({
    "no", "nor", "not", "don't", "doesn't", "didn't", "won't", "wouldn't",
    "can't", "cannot", "couldn't", "shouldn't", "isn't", "aren't", "wasn't",
    "weren't", "hasn't", "haven't", "hadn't", "mustn't", "needn't",
    "before", "after", "until", "against", "only", "all", "any",
})

_STOP_WORDS = _load_stopwords() - _KEEP_WORDS

# ─── Replacement Rules ────────────────────────────────────────────────────────
#
# Each entry is (compiled_pattern, replacement_string).
# Patterns are applied to the lowercased text before stopword removal.

_RULES: list[tuple[re.Pattern, str]] = [
    # Signatures and closings
    (re.compile(r"\b(best regards|kind regards|sincerely|yours truly)\b"), ""),
    (re.compile(r"\b(please let me know if you have any questions|feel free to reach out)\b"), ""),
    # Polite hedges
    (re.compile(r"\b(i would like to|i want to|could you please)\b"), ""),
    (re.compile(r"\b(thank you|thanks)\b"), "ty"),
    # Boolean / conditional compressions
    (re.compile(r"\b(if that is the case|if so)\b"), "if true"),
    (re.compile(r"\bis not equal to\b"), "!="),
    (re.compile(r"\bis equal to\b"), "=="),
]


# ─── Public API ───────────────────────────────────────────────────────────────

def defluff_text(text: str) -> str:
    """
    Applies rule-based phrase compression then removes English stopwords.

    Args:
        text: Cleaned plain-text email body.

    Returns:
        Defluffed, stopword-stripped text ready for SAE filtering.
    """
    lowered = text.lower()
    for pattern, replacement in _RULES:
        lowered = pattern.sub(replacement, lowered)

    words = lowered.split()
    return " ".join(w for w in words if w not in _STOP_WORDS)
