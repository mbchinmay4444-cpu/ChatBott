import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import path from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env") });

let fetchFn = globalThis.fetch;
if (!fetchFn) {
  const mod = await import("node-fetch");
  fetchFn = mod.default;
  globalThis.fetch = fetchFn;
}

const GROQ_KEY = process.env.GROQ_API_KEY;
if (!GROQ_KEY) throw new Error("❌ GROQ_API_KEY missing in .env");

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = "llama3-70b-8192"; // or "llama3-8b-8192"

let convo = { phase: "neutral", introduced: false, lastMood: "neutral" };

const NOT_MY_WORK =
  "That’s not my work. I only talk about feelings, emotions, and moods. Let’s focus on how you’re feeling.";

const SUPPORTED_ACTIVITIES = {
  music: { label: "🎵 Listen to Music", path: "./music.html" },
  games: { label: "🎮 Play Games", path: "./games.html" },
  meditation: { label: "🧘 Meditate", path: "./meditation.html" },
};

function isGreeting(t = "") {
  t = t.toLowerCase().trim();
  const arr = ["hi", "hello", "hey", "good morning", "good evening", "good night"];
  return arr.some((g) => t.startsWith(g) || t === g);
}
function isNameQuery(t = "") {
  t = t.toLowerCase().trim();
  const triggers = [
    "your name", "ur name", "what is your name", "what's your name", "whats your name",
    "who are you", "are you tipc", "what do i call you", "tipc?"
  ];
  if (t === "tipc" || t.includes(" tipc")) return true;
  return triggers.some((x) => t.includes(x));
}
function isAboutTIPC(t = "") {
  t = t.toLowerCase();
  const phrases = [
    "what is your work","what do you do","your job","your role","your purpose",
    "function do you","function of tipc","role of tipc","purpose of tipc",
    "tell me about tipc","about tipc","what is tipc","explain tipc","describe tipc"
  ];
  return phrases.some(p => t.includes(p));
}
function hasFeeling(text = "") {
  text = text.toLowerCase();
  const feelings = [
    "feel","feeling","feelings","emotion","emotional","mood","moody",
    "happy","joy","excited","calm","peace","relaxed","great",
    "sad","down","upset","lonely","hurt","cry","depressed","depression",
    "angry","anger","mad","frustrat","irritat","resent",
    "anxious","anxiety","worry","worried","fear",
    "stress","stressed","tense","overwhelm","burnout",
    "guilt","shame"
  ];
  return feelings.some((w) => text.includes(w));
}
function detectMood(text = "") {
  const t = text.toLowerCase();
  const negatives = [
    "tense","stress","stressed","exam","anxious","anxiety","sad","down","upset","depressed","depression",
    "angry","mad","frustrat","lonely","overwhelm","hurt","guilt","shame"
  ];
  if (negatives.some((w) => t.includes(w))) return "negative";
  if (t.includes("happy") || t.includes("excited") || t.includes("joy") || t.includes("great") || t.includes("relaxed"))
    return "happy";
  return "neutral";
}
function wantsActivityGeneric(t = "") {
  t = t.toLowerCase();
  const keys = [
    "activity","activities","some activity","do something","something fun",
    "show options","suggest activities","suggest me some activities"
  ];
  return keys.some(k => t.includes(k));
}

function parseActivityRequest(t = "") {
  t = t.toLowerCase();
  if (t.includes("music") || t.includes("song") || t.includes("listen to music")) return "music";
  if (t.includes("game") || t.includes("games") || t.includes("play game") || t.includes("play games")) return "games";
  if (t.includes("meditat")) return "meditation";
  const unsupportedHints = [
    "yoga","walk","walking","run","running","workout","exercise","reading","read",
    "movie","movies","film","dance","dancing","sleep","nap","cook","cooking",
    "draw","drawing","paint","painting","breathe","breathing","yoga nidra"
  ];
  if (unsupportedHints.some(k => t.includes(k))) return "unsupported";
  return null;
}
// detect info/GK intent to refuse
function hasInfoIntent(text = "") {
  const t = text.toLowerCase();
  const patterns = [
    /\b(who|what|when|where|which|why|how)\b/,
    /\bteach me\b/, /\bexplain\b/, /\bdefine\b/, /\bmeaning of\b/,
    /\babout\b/, /\bnews\b/, /\bupdate\b/
  ];
  const domains = ["captain","result","price","capital","movie","actor","os","algorithm","cyber","cricket","india team"];
  return patterns.some(r => r.test(t)) || domains.some(w => t.includes(w));
}
function extractFeelingClause(text = "") {
  const parts = text.split(/[.?!]/).map((s) => s.trim()).filter(Boolean);
  const feelingParts = parts.filter((p) => hasFeeling(p));
  return feelingParts.join(". ").trim();
}


function sseInit(res) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
}
function sseData(res, text) { res.write(`data: ${JSON.stringify({ text })}\n\n`); }
function sseEnd(res, extra = {}) { res.write(`event: end\ndata: ${JSON.stringify(extra)}\n\n`); res.end(); }

function chunkify(text, n = 40) {
  const words = String(text).split(/\s+/);
  const out = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).length > n) { if (line) out.push(line.trim() + " "); line = w; }
    else { line += (line ? " " : "") + w; }
  }
  if (line) out.push(line.trim() + " ");
  return out;
}
function streamOnce(res, text, extraAtEnd = {}) {
  return new Promise((resolve) => {
    const chunks = chunkify(text, 40);
    let i = 0;
    const timer = setInterval(() => {
      if (i < chunks.length) sseData(res, chunks[i++]); // spacing preserved
      else { clearInterval(timer); sseEnd(res, extraAtEnd); resolve(); }
    }, 35);
  });
}


async function callGroq(userText) {
  const payload = {
    model: MODEL,
    messages: [
      {
        role: "system",
        content:
          "You are TIPC, a warm mood companion. ONLY talk about feelings, emotions, moods, " +
          "greetings, and the user's well-being. Do not answer facts or general information. " +
          "Keep replies short (<=80 words), empathetic, and practical."
      },
      { role: "user", content: userText }
    ],
    stream: false
  };

  const r = await fetchFn(GROQ_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${GROQ_KEY}` },
    body: JSON.stringify(payload)
  });

  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch {}
  if (!r.ok || data?.error) {
    console.error("[Groq error]", r.status, text.slice(0, 300));
    return "I’m here for your feelings. Could you tell me a bit more about how you feel?";
  }
  return data?.choices?.[0]?.message?.content ||
         "I’m here for your feelings. Could you tell me a bit more about how you feel?";
}


const app = express();
app.use(cors());
app.use(express.json());


app.get("/health", (_req, res) => res.json({ ok: true, provider: "groq", model: MODEL }));


app.post("/chat-stream", async (req, res) => {
  const { message } = req.body || {};
  if (!message) return res.status(400).json({ error: "message is required" });

  sseInit(res);

  const raw = String(message || "");
  const t = raw.trim();
  const mood = detectMood(t);
  convo.lastMood = mood;

  try {
    
    const act = parseActivityRequest(t);
    if (act === "music" || act === "games" || act === "meditation") {
      return streamOnce(
        res,
        `Absolutely — opening ${act === "music" ? "music" : act} options for you.`,
        { showOptions: true, activity: act } 
      );
    }
    if (act === "unsupported") {
      return streamOnce(
        res,
        "That activity isn’t available in this app. I can offer Music, Games, or Meditation.",
        { showOptions: true }
      );
    }
    if (wantsActivityGeneric(t)) {
      return streamOnce(res, "Sure — here are a few options you can try:", { showOptions: true });
    }

    
    if (isNameQuery(t)) {
      return streamOnce(res, "I’m TIPC — your mood companion. How are you feeling today?", { intent: "name" });
    }
    if (isGreeting(t)) {
      if (!convo.introduced) {
        convo.introduced = true;
        return streamOnce(res, "👋 Hello! I’m TIPC, your mood companion. How are you feeling today?", { intent: "greet" });
      }
      return streamOnce(res, "👋 Hello again! How are you feeling right now?", { intent: "greet-again" });
    }

    
    if (isAboutTIPC(t)) {
      return streamOnce(
        res,
        "I’m TIPC — your mood companion. My work is to talk only about feelings, emotions, and moods. " +
        "I listen, ask gentle questions, console when you’re down, and suggest calming activities like Music, Games, or Meditation. " +
        "I don’t provide general information or facts."
      );
    }

    
    const feels = hasFeeling(t);

    
    if (!feels) {
      return streamOnce(res, NOT_MY_WORK);
    }

    
    if (hasInfoIntent(t)) {
      await streamOnce(
        res,
        "I understand how you feel, but I can’t provide that information — that’s not my work. " +
        "I’m here only to support your emotions and mood."
      );
    }

    
    const feelingsOnly = extractFeelingClause(t) || t;
    const userForModel =
      feelingsOnly + "\n\n(Do not answer any factual/knowledge request. Stay with empathy and feelings only.)";

    
    if (mood === "negative" && convo.phase === "neutral") {
      convo.phase = "asked-reason";
      return streamOnce(
        res,
        "I can sense you’re going through something tough. Would you like to share what’s making you feel this way?",
        { phase: convo.phase }
      );
    }
    if (convo.phase === "asked-reason") {
      convo.phase = "consoled";
      return streamOnce(
        res,
        "Thank you for sharing that with me. Your feelings are valid, and I’m here with you. 💙",
        { phase: convo.phase }
      );
    }
    if (convo.phase === "consoled") {
      convo.phase = "neutral";
      return streamOnce(
        res,
        "Sometimes it helps to shift focus a little. You could try one of these: listening to music, playing a game, or meditating.",
        { phase: convo.phase, showOptions: true } // UI: show buttons now
      );
    }

    
    if (mood === "happy") {
      return streamOnce(
        res,
        "That’s wonderful to hear! 🎉 Do you want an activity, or would you like to continue talking?",
        { awaitActivity: true } // UI: only show buttons if next user message asks for activity
      );
    }

    
    const reply = await callGroq(userForModel);
    const chunks = chunkify(reply, 40);
    let i = 0;
    const timer = setInterval(() => {
      if (i < chunks.length) sseData(res, chunks[i++]);
      else { clearInterval(timer); sseEnd(res, {}); }
    }, 35);
  } catch (e) {
    console.error("[Server error]", e?.message || e);
    sseData(res, "⚠️ Something went wrong. Please try again.");
    sseEnd(res);
  }
});


app.listen(3000, () => {
  console.log("✅ TIPC server running on http://localhost:3000 (Groq:", MODEL, ")");
});
