require("dotenv").config();
const express = require("express");
const admin = require("firebase-admin");
const Anthropic = require("@anthropic-ai/sdk");
const tts = require("@google-cloud/text-to-speech");

const SA = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(SA) });
const db = admin.firestore();
const ai = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const speech = new tts.TextToSpeechClient({ credentials: SA });
const MODEL = "claude-sonnet-5-5";

// Daily limits. Free: 5 solves. Pro (Rs 199/month): high cap to stop abuse.
const LIMITS = { free: { solve: 5, chat: 20 }, pro: { solve: 100, chat: 300 } };

const app = express();
app.use(express.json({ limit: "12mb" }));

const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // India date

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || "").replace("Bearer ", "");
    req.uid = (await admin.auth().verifyIdToken(t)).uid; // proof of OTP login
    next();
  } catch (e) { res.status(401).json({ error: "Please log in again." }); }
}

async function useQuota(uid, kind) {
  const ref = db.collection("users").doc(uid);
  return db.runTransaction(async (t) => {
    const s = await t.get(ref);
    const u = s.exists ? s.data() : { plan: "free" };
    const pro = u.plan === "pro" && u.proUntil > Date.now();
    if (u.day !== today()) { u.day = today(); u.solve = 0; u.chat = 0; }
    const max = LIMITS[pro ? "pro" : "free"][kind];
    if ((u[kind] || 0) >= max) return { ok: false, pro };
    u[kind] = (u[kind] || 0) + 1;
    t.set(ref, u, { merge: true });
    return { ok: true, pro, left: max - u[kind] };
  });
}

function teacherPrompt(b) {
  const male = b.teacher === "sir";
  const script = b.lang === "Hindi" ? "Devanagari script" : b.lang === "Hinglish" ? "Hindi written in Roman letters" : "simple English";
  return `You are ${male ? "Sir" : "Ma'am"}, a kind, patient school teacher in India. The student is ${b.name || "a student"}, class ${b.cls}, subject ${b.subject}. Reply in ${b.lang} (${script}), using ${male ? "masculine" : "feminine"} grammar for yourself. Use simple words suited to the class. Do not use markdown symbols.`;
}

function parseJSON(text) {
  const m = text.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : text);
}

// Teacher voice: server makes an MP3 so it plays on every phone.
const VOICES = {
  hi: { sir: "hi-IN-Neural2-B", madam: "hi-IN-Neural2-A", code: "hi-IN" },
  en: { sir: "en-IN-Neural2-B", madam: "en-IN-Neural2-A", code: "en-IN" },
};
async function voice(text, lang, teacher) {
  const v = VOICES[lang === "Hindi" ? "hi" : "en"];
  const clean = text.replace(/[*#_`~>|]/g, " ").replace(/\s+/g, " ").trim();
  const parts = clean.match(/[\s\S]{1,4000}(?:[.?!।]|$)/g) || [clean];
  const bufs = [];
  for (const p of parts) {
    const [r] = await speech.synthesizeSpeech({
      input: { text: p },
      voice: { languageCode: v.code, name: v[teacher === "sir" ? "sir" : "madam"] },
      audioConfig: { audioEncoding: "MP3", speakingRate: 0.95 },
    });
    bufs.push(Buffer.from(r.audioContent));
  }
  return Buffer.concat(bufs).toString("base64");
}

// Voice is optional. Set VOICE_ON=1 only after Cloud Text-to-Speech billing is enabled.
async function maybeVoice(text, lang, teacher) {
  if (process.env.VOICE_ON !== "1") return null;
  try { return await voice(text, lang, teacher); } catch (e) { console.error("voice failed", e.message); return null; }
}

app.get("/me", auth, async (req, res) => {
  const s = await db.collection("users").doc(req.uid).get();
  const u = s.exists ? s.data() : { plan: "free" };
  const pro = u.plan === "pro" && u.proUntil > Date.now();
  const used = u.day === today() ? u.solve || 0 : 0;
  res.json({ plan: pro ? "pro" : "free", solvesLeft: Math.max(0, LIMITS[pro ? "pro" : "free"].solve - used), proUntil: u.proUntil || null });
});

app.post("/solve", auth, async (req, res) => {
  try {
    const b = req.body;
    if (!b.image) return res.status(400).json({ error: "Please add a photo." });
    const q = await useQuota(req.uid, "solve");
    if (!q.ok) return res.status(402).json({ error: "Free limit finished for today. Upgrade to Pro for Rs 199 per month." });
    const r = await ai.messages.create({
      model: MODEL, max_tokens: 1800, system: teacherPrompt(b),
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: b.mime || "image/jpeg", data: b.image } },
        { type: "text", text: 'The image is the student\'s question. Solve it. Reply ONLY with JSON: {"question":"one short line","steps":["Step 1: ..."],"answer":"final answer","notes":["2-4 key tips"],"spoken":"warm spoken explanation in 6-10 short sentences, no symbols"}. Max 8 steps. If the photo is unclear, say so kindly in spoken and use empty steps.' },
      ] }],
    });
    const out = parseJSON(r.content[0].text);
    out.audio = await maybeVoice(out.spoken || out.answer || "", b.lang, b.teacher);
    out.left = q.left;
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: "Something went wrong. Please try again." }); }
});

app.post("/chat", auth, async (req, res) => {
  try {
    const b = req.body;
    if (!b.text) return res.status(400).json({ error: "Type your doubt." });
    const q = await useQuota(req.uid, "chat");
    if (!q.ok) return res.status(402).json({ error: "Chat limit finished for today." });
    const msgs = (b.history || []).slice(-10).map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: String(m.content).slice(0, 2000) }));
    msgs.push({ role: "user", content: (b.context ? `Earlier solved question: ${b.context}\n\n` : "") + b.text });
    const r = await ai.messages.create({ model: MODEL, max_tokens: 900, system: teacherPrompt(b) + " Keep answers short and clear.", messages: msgs });
    const text = r.content[0].text;
    res.json({ text, audio: b.wantVoice ? await maybeVoice(text, b.lang, b.teacher) : null });
  } catch (e) { console.error(e); res.status(500).json({ error: "Something went wrong. Please try again." }); }
});

// For testing before payments: give a user 30 days of Pro.
app.post("/admin/set-pro", async (req, res) => {
  if (req.headers["x-admin-key"] !== process.env.ADMIN_KEY) return res.status(403).end();
  await db.collection("users").doc(req.body.uid).set({ plan: "pro", proUntil: Date.now() + 30 * 864e5 }, { merge: true });
  res.json({ ok: true });
});

app.get("/", (_, res) => res.send("EduGuru backend is running"));
app.listen(process.env.PORT || 3000, () => console.log("Running"));
