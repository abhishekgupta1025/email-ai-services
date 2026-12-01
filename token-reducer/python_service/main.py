"""
main.py – FastAPI entry point for the Email Token Reducer microservice.

Accepts a raw Gmail message (base64url-encoded), runs it through the full
token-reduction pipeline, and returns cleaned semantic chunks with stats.
"""

import base64
import os

import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from utils.cleaner import extract_text_from_mime, extract_raw_text_from_mime_without_sanitization
from utils.defluffer import defluff_text
from utils.llmlingua_filter import llmlingua_filter
from utils.semantic_chunker import semantic_chunk

# ─── App ──────────────────────────────────────────────────────────────────────

app = FastAPI(
    title="Email Token Reducer",
    description="NLP pipeline that strips, defluffs, filters, and chunks raw emails.",
    version="1.0.0",
)

# ─── Schema ───────────────────────────────────────────────────────────────────

class Stage1Request(BaseModel):
    raw_email_base64: str

class Stage1Response(BaseModel):
    text: str

class Stage2Request(BaseModel):
    text: str

class Stage2Response(BaseModel):
    text: str

class Stage3Request(BaseModel):
    text: str
    compression_rate: float = 0.5

class Stage3Response(BaseModel):
    text: str

class Stage4Request(BaseModel):
    text: str
    similarity_threshold: float = 0.3

class Stage4Response(BaseModel):
    chunks: list[str]


class ProcessEmailRequest(BaseModel):
    raw_email_base64: str  # base64url-encoded raw MIME message from Gmail API
    stage1: bool = True
    stage2: bool = True
    stage3: bool = True
    stage4: bool = True
    compression_rate: float = 0.5
    similarity_threshold: float = 0.3


class PipelineStats(BaseModel):
    original_chars: int
    processed_chars: int
    num_chunks: int
    reduction_pct: float


class ProcessEmailResponse(BaseModel):
    status: str
    stats: PipelineStats
    chunks: list[str]
    metadata: dict


# ─── Routes ───────────────────────────────────────────────────────────────────

@app.post("/stage1", response_model=Stage1Response)
def run_stage1(request: Stage1Request) -> Stage1Response:
    """Stage 1: Decode MIME & HTML Sanitize/Normalize"""
    try:
        padded = request.raw_email_base64 + "=" * (-len(request.raw_email_base64) % 4)
        raw_bytes = base64.urlsafe_b64decode(padded)
        clean_text, _ = extract_text_from_mime(raw_bytes)
        return Stage1Response(text=clean_text)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

@app.post("/stage2", response_model=Stage2Response)
def run_stage2(request: Stage2Request) -> Stage2Response:
    """Stage 2: Defluffing & Stopword Removal"""
    try:
        defluffed = defluff_text(request.text)
        return Stage2Response(text=defluffed)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

@app.post("/stage3", response_model=Stage3Response)
def run_stage3(request: Stage3Request) -> Stage3Response:
    """Stage 3: LLMLingua-2 Token Classification Compression"""
    try:
        filtered = llmlingua_filter(request.text, compression_rate=request.compression_rate)
        return Stage3Response(text=filtered)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

@app.post("/stage4", response_model=Stage4Response)
def run_stage4(request: Stage4Request) -> Stage4Response:
    """Stage 4: Semantic Chunking using Sentence Embeddings"""
    try:
        chunks = semantic_chunk(request.text, similarity_threshold=request.similarity_threshold)
        return Stage4Response(chunks=chunks)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/process_email", response_model=ProcessEmailResponse)
def process_email(request: ProcessEmailRequest) -> ProcessEmailResponse:
    """
    Full token-reduction pipeline:

    Exposes configuration parameters to enable or disable specific stages.
    """
    try:
        # Gmail API uses base64url without padding; restore it before decoding
        padded = request.raw_email_base64 + "=" * (-len(request.raw_email_base64) % 4)
        raw_bytes = base64.urlsafe_b64decode(padded)

        # 1. Stage 1: MIME Extraction
        if request.stage1:
            clean_text, metadata = extract_text_from_mime(raw_bytes)
        else:
            clean_text, metadata = extract_raw_text_from_mime_without_sanitization(raw_bytes)

        current_text = clean_text

        # 2. Stage 2: Defluffing & Stopwords
        if request.stage2:
            current_text = defluff_text(current_text)

        # 3. Stage 3: LLMLingua-2 Compression
        if request.stage3:
            current_text = llmlingua_filter(current_text, compression_rate=request.compression_rate)

        # 4. Stage 4: Semantic Chunking
        if request.stage4:
            chunks = semantic_chunk(current_text, similarity_threshold=request.similarity_threshold)
        else:
            chunks = [current_text]

        processed_text = " ".join(chunks)
        orig_chars     = len(clean_text)
        proc_chars     = len(processed_text)
        # Clamp to [0, 100] — proc_chars can exceed orig_chars when chunks are
        # rejoined with spaces, which would produce a negative percentage.
        if orig_chars:
            reduction_pct = round(max(0.0, (1 - proc_chars / orig_chars) * 100), 1)
        else:
            reduction_pct = 0.0

        return ProcessEmailResponse(
            status="success",
            stats=PipelineStats(
                original_chars=orig_chars,
                processed_chars=proc_chars,
                num_chunks=len(chunks),
                reduction_pct=reduction_pct,
            ),
            chunks=chunks,
            metadata=metadata,
        )

    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc



# ─── Plain-text compression (used by MailBrief) ───────────────────────────────

class CompressTextRequest(BaseModel):
    text: str
    defluff: bool = True           # Stage 2: filler phrases + stopwords (negations kept)
    llmlingua: bool = True         # Stage 3: LLMLingua-2 token classification
    compression_rate: float = 0.5  # fraction of tokens LLMLingua-2 keeps


class CompressTextResponse(BaseModel):
    text: str
    original_chars: int
    compressed_chars: int
    reduction_pct: float


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


@app.post("/compress_text", response_model=CompressTextResponse)
def compress_text(request: CompressTextRequest) -> CompressTextResponse:
    """
    Compresses an already-extracted plain-text email body.

    MailBrief has already decoded the MIME message and stripped quoted reply
    history, so this runs only the reduction stages. Semantic chunking is
    skipped: it groups sentences for retrieval but does not remove tokens.
    """
    try:
        text = request.text.strip()
        if request.defluff:
            text = defluff_text(text)
        if request.llmlingua and text:
            text = llmlingua_filter(text, compression_rate=request.compression_rate)

        orig, comp = len(request.text.strip()), len(text)
        pct = round(max(0.0, (1 - comp / orig) * 100), 1) if orig else 0.0
        return CompressTextResponse(
            text=text, original_chars=orig, compressed_chars=comp, reduction_pct=pct
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc



# ─── Dev Server ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    uvicorn.run("main:app", host="127.0.0.1", port=int(os.getenv("PORT", "8001")), reload=True)
