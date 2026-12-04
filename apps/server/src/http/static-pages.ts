import { existsSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";

export function registerStaticPages(app: FastifyInstance, staticDir: string) {
  void app.register(fastifyStatic, { root: staticDir, prefix: "/" });
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" || req.url.startsWith("/api")) return;
    const pathname = (req.url.split("?")[0] ?? "/").split("#")[0]!;
    if (pathname === "/" || pathname.includes(".")) return;
    const relative = pathname.replace(/^\/+/, "");
    if (existsSync(path.join(staticDir, relative, "index.html"))) {
      // sendFile accepts a URL-style path, even when the filesystem uses backslashes.
      return reply.sendFile(path.posix.join(relative, "index.html"));
    }
  });
}
