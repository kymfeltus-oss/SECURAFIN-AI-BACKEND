# SecuraFin-AI Console

This is the isolated Next.js preview shell for the existing FELTUS BASE console.
The original `public/app.html`, `public/app.css`, and `public/app.js` remain
unchanged in the backend project. The copied legacy console is served inside a
same-origin iframe, while the Next.js server proxies only `/api/*` and
`/health*` to the existing Render backend.

For local development, copy `frontend/.env.example`; it targets the backend at
`http://localhost:4310`. Before deploying this preview to Vercel, set
`BACKEND_API_URL` to the verified HTTPS Render backend origin. No database
credentials belong in this frontend.
