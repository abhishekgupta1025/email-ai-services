"""
sae_filter.py – Token-level importance filtering via a tiny bidirectional LM.

Uses `distilbert-base-uncased` as a fast, attention-supporting approximation
of a Sparse Autoencoder. Tokens that receive low attention from the [CLS]
position are dropped as low-value, reducing sequence length before the main
model sees the text.

Note: `prajjwal1/bert-tiny` does NOT support `output_attentions=True` and will
raise a ValueError at runtime. `distilbert-base-uncased` (66 M params) is the
smallest HuggingFace model that reliably exposes attentions.
"""

import torch
from transformers import AutoModel, AutoTokenizer

# ─── Model Setup ──────────────────────────────────────────────────────────────

_MODEL_NAME = "distilbert-base-uncased"
_tokenizer  = AutoTokenizer.from_pretrained(_MODEL_NAME)
_model      = AutoModel.from_pretrained(_MODEL_NAME)
_model.eval()   # Inference-only; disables dropout

_SPECIAL_TOKENS = {"[CLS]", "[SEP]", "[PAD]"}


# ─── Public API ───────────────────────────────────────────────────────────────

def sae_filter(text: str, threshold: float = 0.01) -> str:
    """
    Screens the input text at the token level, dropping tokens whose CLS
    attention score falls below *threshold*.

    The attention is averaged across all heads of the final encoder layer, then
    the row corresponding to [CLS] (index 0) is used as an importance signal
    for every other token.

    Args:
        text:      Defluffed plain text.
        threshold: Minimum CLS-attention score to retain a token.
                   Lower = keep more tokens; higher = more aggressive filtering.

    Returns:
        Reconstructed string containing only the high-importance tokens.
        Returns the original text unchanged if attention extraction fails.
    """
    if not text.strip():
        return ""

    inputs    = _tokenizer(text, return_tensors="pt", truncation=True, max_length=512)
    token_ids = inputs["input_ids"].squeeze(0)
    tokens    = _tokenizer.convert_ids_to_tokens(token_ids)

    with torch.no_grad():
        outputs = _model(**inputs, output_attentions=True)

    if not outputs.attentions:
        # Fallback: model doesn't expose attentions — return text as-is
        return text

    # Average attention across heads for the last layer → shape (seq, seq)
    last_layer_attn = outputs.attentions[-1]           # (1, heads, seq, seq)
    avg_attn        = last_layer_attn.mean(dim=1).squeeze(0)  # (seq, seq)
    cls_attn        = avg_attn[0]                      # (seq,)

    kept: list[str] = []
    for token, score in zip(tokens, cls_attn):
        if token in _SPECIAL_TOKENS:
            continue
        if score.item() <= threshold:
            continue
        # Re-join WordPiece sub-word fragments (e.g. "##ing" → append to prev)
        if token.startswith("##") and kept:
            kept[-1] += token[2:]
        else:
            kept.append(token)

    # If the filter removed everything, return the original to avoid empty output
    return " ".join(kept) if kept else text
