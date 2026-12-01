"""
llmlingua_filter.py – Token-level importance filtering using LLMLingua-2.

Replaces the previous SAE attention-based heuristic with a distilled
bidirectional encoder trained specifically for token classification and
prompt compression.
"""

import os

from llmlingua import PromptCompressor

# ─── Model Setup ──────────────────────────────────────────────────────────────

_MODEL_NAME = "microsoft/llmlingua-2-bert-base-multilingual-cased-meetingbank"

# Initialize global compressor
# Using the BERT-base variant for lower memory footprint and latency
def _pick_device() -> str:
    """LLMLINGUA_DEVICE=cpu|cuda|auto (default auto: GPU when available)."""
    choice = os.getenv("LLMLINGUA_DEVICE", "auto").lower()
    if choice != "auto":
        return choice
    import torch
    return "cuda" if torch.cuda.is_available() else "cpu"


_DEVICE = _pick_device()
_compressor = PromptCompressor(
    model_name=_MODEL_NAME,
    use_llmlingua2=True,
    device_map=_DEVICE,
)
print(f"[llmlingua] LLMLingua-2 running on {_DEVICE}")

# Tokens LLMLingua-2 must never drop. Without this it removes negations
# ("do not send the invoice" -> "send invoice"), which flips an email's meaning.
_FORCE_TOKENS = [
    "\n", "?", "!",
    "not", "no", "nor", "never", "cannot", "can't", "don't", "won't",
    "isn't", "aren't", "wasn't", "didn't", "doesn't", "shouldn't", "without",
]

# ─── Public API ───────────────────────────────────────────────────────────────

def llmlingua_filter(text: str, compression_rate: float = 0.5) -> str:
    """
    Screens the input text at the token level using LLMLingua-2's token
    classification model.

    Args:
        text:             Defluffed plain text.
        compression_rate: The target compression ratio (0.0 to 1.0).
                          Lower = keep fewer tokens (more aggressive filtering).
                          Higher = keep more tokens.

    Returns:
        Reconstructed string containing only the high-importance tokens.
    """
    if not text.strip():
        return ""

    results = _compressor.compress_prompt(
        [text],
        rate=compression_rate,
        force_tokens=_FORCE_TOKENS,
        force_reserve_digit=True,  # keep numbers: amounts, dates, times
    )
    return results["compressed_prompt"]
