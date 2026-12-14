"use client";

export default function LegacyConsole() {
  return (
    <main className="legacy-console">
      <iframe
        className="legacy-console-frame"
        src="/legacy/app.html"
        title="SecuraFin-AI workspace console"
      />
    </main>
  );
}
