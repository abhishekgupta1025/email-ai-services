"""
semantic_chunker.py – Meaning-aware text segmentation.

Splits text into variable-length chunks based on shifts in semantic meaning
rather than arbitrary character or word counts. Sentence embeddings from
`all-MiniLM-L6-v2` are compared pairwise; a cosine-similarity drop below the
threshold signals a topic boundary where a new chunk begins.
"""

import nltk
import numpy as np
from sentence_transformers import SentenceTransformer

# ─── Setup ────────────────────────────────────────────────────────────────────

def _ensure_punkt() -> None:
    """
    Downloads the Punkt sentence tokenizer data if not already present.

    NLTK 3.9+ renamed the resource from 'punkt' to 'punkt_tab'. We attempt
    to find both names and download whichever is missing.
    """
    for resource in ("tokenizers/punkt_tab", "tokenizers/punkt"):
        try:
            nltk.data.find(resource)
            return  # Found — no download needed
        except LookupError:
            pass

    # Neither found — download both to cover all NLTK versions
    nltk.download("punkt",     quiet=True)
    nltk.download("punkt_tab", quiet=True)


_ensure_punkt()

_EMBEDDING_MODEL = SentenceTransformer("all-MiniLM-L6-v2")


# ─── Public API ───────────────────────────────────────────────────────────────

def semantic_chunk(text: str, similarity_threshold: float = 0.3) -> list[str]:
    """
    Segments *text* into semantically coherent chunks.

    Each sentence is embedded and compared to its predecessor. When the
    cosine similarity falls below *similarity_threshold*, the current chunk is
    closed and a new one starts. This keeps complete topic contexts intact and
    minimises the total number of chunks (and therefore LLM round-trips).

    Args:
        text:                 SAE-filtered plain text.
        similarity_threshold: Cosine-similarity cutoff for topic boundaries.
                              Lower values produce fewer, larger chunks.

    Returns:
        List of text chunks ordered as they appear in the original email.
        Returns a list with the original text as a single chunk if it contains
        only one sentence or if sentence tokenization produces no output.
    """
    if not text.strip():
        return []

    sentences = nltk.sent_tokenize(text)
    if not sentences:
        return [text]
    if len(sentences) == 1:
        return sentences

    embeddings = _EMBEDDING_MODEL.encode(sentences)

    chunks:  list[str] = []
    current: list[str] = [sentences[0]]

    for i in range(1, len(sentences)):
        sim = _cosine_similarity(embeddings[i], embeddings[i - 1])
        if sim >= similarity_threshold:
            current.append(sentences[i])
        else:
            chunks.append(" ".join(current))
            current = [sentences[i]]

    chunks.append(" ".join(current))
    return chunks


# ─── Private Helpers ──────────────────────────────────────────────────────────

def _cosine_similarity(v1: np.ndarray, v2: np.ndarray) -> float:
    """Returns the cosine similarity between two 1-D numpy vectors."""
    norm = np.linalg.norm(v1) * np.linalg.norm(v2)
    return 0.0 if norm == 0 else float(np.dot(v1, v2) / norm)
