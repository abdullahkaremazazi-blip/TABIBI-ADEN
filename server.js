// TABIBI ADEN - static server (no dependencies) — hardened
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 8000;
const HOST = "0.0.0.0";
const ROOT = __dirname;
// Only these file types may ever be served. Everything else (dotfiles,
// .git/, server.js, package.json, ...) is refused.
const ALLOWED_EXT = new Set([".html", ".css", ".js", ".json", ".png", ".jpg", ".jpeg", ".svg", ".ico", ".webp", ".woff2", ".txt"]);
const DENY_FILES = new Set(["server.js", "package.json"]);

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(req.url.split("?")[0]);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("400 - طلب غير صالح");
  }
  if (urlPath === "/") urlPath = "/index.html";

  const segments = urlPath.split("/").filter(Boolean);
  const blocked =
    segments.some((s) => s.startsWith(".")) || // .git, .env, ...
    DENY_FILES.has(segments[segments.length - 1]) ||
    !ALLOWED_EXT.has(path.extname(urlPath).toLowerCase());

  const file = path.normalize(path.join(ROOT, urlPath));
  const insideRoot = file === ROOT || file.startsWith(ROOT + path.sep);

  if (blocked || !insideRoot) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    return res.end("404 - غير موجود");
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
      return res.end("404 - غير موجود");
    }
    const ext = path.extname(file).toLowerCase();
    const type = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".webp": "image/webp", ".woff2": "font/woff2" }[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
    });
    res.end(data);
  });
});

server.on("error", (err) => {
  console.error("Server error:", err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => console.log(`طبيبي عدن يعمل على http://${HOST}:${PORT} `));
