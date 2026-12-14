# SecuraFin-AI Console

This is the isolated Next.js preview shell for the existing FELTUS BASE console.
The original `public/app.html`, `public/app.css`, and `public/app.js` remain
unchanged in the backend project. The copied legacy console is served inside a
same-origin iframe, while the Next.js server proxies only `/api/*` and
`/health*` to the existing Render backend.

Set `BACKEND_API_URL` to the verified HTTPS Render backend origin before
running the preview or deploying to Vercel. No database credentials belong in
this frontend.
