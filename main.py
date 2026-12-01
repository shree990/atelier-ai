"""AI Student Chatbot - FastAPI backend.
Run:  python -m uvicorn main:app --reload      then open http://127.0.0.1:8000
"""
import io, json, os, sqlite3, time, uuid
from pathlib import Path
from typing import List, Optional

from dotenv import load_dotenv  
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from pypdf import PdfReader

load_dotenv(Path(__file__).parent / ".env")
BASE = Path(__file__).parent
DB_PATH = BASE / "studybot.db"
MAX_PDF_MB, MAX_DOC_CHARS, MAX_HISTORY = 20, 60_000, 16

MODELS = {
    "gemini": os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite"),
    "deepseek": os.getenv("DEEPSEEK_MODEL", "deepseek-flash"),
    "openai": os.getenv("OPENAI_MODEL", "gpt-4o-mini"),
}
KEY_ENV = {"gemini": "GEMINI_API_KEY", "deepseek": "DEEPSEEK_API_KEY", "openai": "OPENAI_API_KEY"}

BASE_PROMPT = ("You are Atelier, a patient, accurate study assistant for students. Format answers in Markdown. "
               "Write math with LaTeX: $inline$ and $$display$$. Use fenced code blocks with language tags. "
               "If you are unsure, say so rather than guessing.")
MODE_PROMPTS = {
    "tutor": "MODE: Concept Tutor. Explain from first principles with intuition, one simple analogy, and a worked example. Check understanding at the end with one short question.",
    "exam": "MODE: Exam Notes. Produce concise, revision-ready notes: headings, bullet points, key definitions in bold, formulas, and a short 'common mistakes' list.",
    "quiz": "MODE: Quiz Me. Ask ONE question at a time, wait for the student's answer, then grade it, explain the correct answer, and ask the next question with adaptive difficulty.",
    "math": "MODE: Step-by-Step Math. Solve problems in numbered steps, show every algebraic transformation in LaTeX, state the rule used at each step, and verify the final answer.",
}

app = FastAPI(title="AI Student Chatbot")
app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")


# ---------- SQLite persistence ----------
def db():
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    return con


with db() as con:
    con.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated REAL NOT NULL)")
    con.execute("CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, name TEXT, pages INTEGER, text TEXT, created REAL)")


class ChatRequest(BaseModel):
    message: str
    model_provider: str = "gemini"
    study_mode: str = "tutor"
    doc_id: Optional[str] = None
    history: List[dict] = []


@app.get("/")
def index():
    return FileResponse(BASE / "templates" / "index.html")


@app.get("/api/providers")
def providers():
    return {p: {"available": bool(os.getenv(KEY_ENV[p])), "model": MODELS[p]} for p in MODELS}


@app.get("/api/sessions")
def list_sessions():
    with db() as con:
        return [json.loads(r["data"]) for r in con.execute("SELECT data FROM sessions ORDER BY updated DESC LIMIT 200")]


@app.put("/api/sessions/{sid}")
def save_session(sid: str, payload: dict):
    with db() as con:
        con.execute("INSERT OR REPLACE INTO sessions VALUES (?,?,?)", (sid, json.dumps(payload), payload.get("updated", time.time() * 1000)))
    return {"ok": True}


@app.delete("/api/sessions/{sid}")
def delete_session(sid: str):
    with db() as con:
        con.execute("DELETE FROM sessions WHERE id=?", (sid,))
    return {"ok": True}


@app.post("/api/upload-pdf")
async def upload_pdf(file: UploadFile = File(...)):
    if not (file.filename or "").lower().endswith(".pdf"):
        raise HTTPException(400, "Please upload a PDF file.")
    raw = await file.read()
    if len(raw) > MAX_PDF_MB * 1024 * 1024:
        raise HTTPException(413, f"PDF is larger than {MAX_PDF_MB} MB.")
    try:
        reader = PdfReader(io.BytesIO(raw))
        pages = [(p.extract_text() or "").strip() for p in reader.pages]
    except Exception as e:
        raise HTTPException(400, f"Could not read this PDF: {e}")
    text = "\n\n".join(f"[Page {i + 1}]\n{t}" for i, t in enumerate(pages) if t)
    if not text:
        raise HTTPException(422, "No selectable text found. Scanned PDFs need OCR first.")
    doc_id = uuid.uuid4().hex[:12]
    with db() as con:
        con.execute("INSERT INTO docs VALUES (?,?,?,?,?)", (doc_id, file.filename, len(pages), text, time.time()))
    summary = " ".join(text.split())[:320] + "…"
    return {"doc_id": doc_id, "name": file.filename, "pages": len(pages), "chars": len(text), "summary": summary}


# ---------- Streaming ----------
def sse(obj) -> str:
    return f"data: {json.dumps(obj)}\n\n"


def stream_gemini(system, history, message):
    from google import genai
    from google.genai import types
    client = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))
    contents = [types.Content(role="user" if m["role"] == "user" else "model", parts=[types.Part(text=m["content"])]) for m in history]
    contents.append(types.Content(role="user", parts=[types.Part(text=message)]))
    cfg = types.GenerateContentConfig(system_instruction=system)
    for chunk in client.models.generate_content_stream(model=MODELS["gemini"], contents=contents, config=cfg):
        if chunk.text:
            yield chunk.text


def stream_openai_compatible(provider, system, history, message):
    from openai import OpenAI
    kwargs = {"api_key": os.getenv(KEY_ENV[provider])}
    if provider == "deepseek":
        kwargs["base_url"] = "https://api.deepseek.com"
    client = OpenAI(**kwargs)
    msgs = [{"role": "system", "content": system}] + history + [{"role": "user", "content": message}]
    stream = client.chat.completions.create(model=MODELS[provider], messages=msgs, stream=True)
    for chunk in stream:
        if chunk.choices and chunk.choices[0].delta.content:
            yield chunk.choices[0].delta.content


@app.post("/api/chat/stream")
def chat_stream(req: ChatRequest):
    message = req.message.strip()
    if not message:
        raise HTTPException(400, "Message is empty.")

    # Graceful fallback when the chosen provider has no key
    provider, notice = req.model_provider, None
    if provider not in MODELS or not os.getenv(KEY_ENV[provider]):
        fallback = next((p for p in MODELS if os.getenv(KEY_ENV[p])), None)
        if not fallback:
            return StreamingResponse(iter([sse({"error": "No API keys configured. Add at least one key to your .env file."}), "data: [DONE]\n\n"]), media_type="text/event-stream")
        notice = f"{provider.title()} is not configured, so {fallback.title()} answered instead."
        provider = fallback

    system = BASE_PROMPT + "\n\n" + MODE_PROMPTS.get(req.study_mode, MODE_PROMPTS["tutor"])
    if req.doc_id:
        with db() as con:
            row = con.execute("SELECT name, text FROM docs WHERE id=?", (req.doc_id,)).fetchone()
        if row:
            system += (f"\n\nThe student uploaded lecture notes ('{row['name']}'). Ground your answers in them and cite page numbers "
                       f"like (p. 3). If the notes do not cover the question, say so, then answer from general knowledge.\n\n"
                       f"--- NOTES START ---\n{row['text'][:MAX_DOC_CHARS]}\n--- NOTES END ---")

    history = [{"role": "user" if m.get("role") == "user" else "assistant", "content": str(m.get("content", ""))}
               for m in req.history[-MAX_HISTORY:] if m.get("content")]

    def gen():
        if notice:
            yield sse({"notice": notice})
        try:
            src = stream_gemini(system, history, message) if provider == "gemini" else stream_openai_compatible(provider, system, history, message)
            for token in src:
                yield sse({"token": token})
        except Exception as e:  # surface provider errors to the UI
            yield sse({"error": f"{provider.title()} error: {str(e)[:300]}"})
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
