# EduGuru AI backend

What it does: OTP-verified login (Firebase), daily limits (Free 5 solves, Pro Rs 199/month),
AI solving (Claude), and the teacher's voice as an MP3 (Google Text-to-Speech).

## One-time setup
1. **Firebase**: create a project at console.firebase.google.com.
   - Authentication > Sign-in method > turn on **Phone** (and Email).
   - Build > Firestore Database > Create (production mode).
   - Project settings > Service accounts > Generate new private key. Save the JSON.
2. **Voice**: in Google Cloud Console (same project), enable **Cloud Text-to-Speech API**.
3. **AI key**: get an API key from console.anthropic.com.
4. Copy `.env.example` to `.env` and fill the 3 values (the service account JSON must be on one line).

## Run on your computer
    npm install
    npm start
Open http://localhost:3000 and you should see "EduGuru backend is running".

## Put it online (so the app can reach it)
Use Render.com or Railway.app: connect this folder (via GitHub), add the same 3 values as
environment variables, start command `npm start`. You get a public URL for the app.

## What the app calls
- `GET /me` (plan and solves left)
- `POST /solve` { image (base64), mime, cls, subject, lang, teacher: "sir"|"madam", name }
  returns question, steps, answer, notes, spoken, audio (MP3 base64), left
- `POST /chat` { text, history, context, cls, subject, lang, teacher, name, wantVoice }
- every call needs the header `Authorization: Bearer <Firebase ID token>`
- `POST /admin/set-pro` { uid } with header `x-admin-key` (testing only)

## Still to add later
Razorpay payment webhook (to set Pro automatically), admin dashboard, parental consent for under 13.
