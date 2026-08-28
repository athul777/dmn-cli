// DMN-3 spike — throwaway. Stand-in for the future `dmn serve` daemon.
// A trivial Bun HTTP server with a /health endpoint, a /crash route to
// demonstrate restart-on-crash, and graceful SIGTERM/SIGINT handling to
// demonstrate kill-on-quit. Compiled with `bun build --compile`.

const port = Number(process.env.PORT ?? process.argv[2] ?? 7777);
const startedAt = Date.now();

const server = Bun.serve({
  port,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/health") {
      return Response.json({
        status: "ok",
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
      });
    }
    if (pathname === "/crash") {
      // Simulate an unexpected daemon death so the supervisor can restart it.
      setTimeout(() => process.exit(1), 10);
      return new Response("crashing", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(`[health-server] pid=${process.pid} listening on :${server.port}`);

function shutdown(signal: string) {
  console.log(`[health-server] ${signal} → graceful shutdown`);
  server.stop();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
