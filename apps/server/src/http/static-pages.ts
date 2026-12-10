import { stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";

export function registerStaticPages(app: FastifyInstance, staticDir: string) {
  void app.register(fastifyStatic, {
    root: staticDir, prefix: "/",
    setHeaders(response,file){
      const relative=path.relative(staticDir,file).split(path.sep).join('/');
      // Next's versioned assets are immutable; HTML must revalidate after deploy.
      response.header('Cache-Control',relative.startsWith('_next/static/')
        ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" || req.url.startsWith("/api")) return;
    const pathname = (req.url.split("?")[0] ?? "/").split("#")[0]!;
    if (pathname === "/" || pathname.includes(".")) return;
    const relative = pathname.replace(/^\/+/, "");
    if (await stat(path.join(staticDir, relative, "index.html")).then(s=>s.isFile(),()=>false)) {
      // sendFile accepts a URL-style path, even when the filesystem uses backslashes.
      return reply.sendFile(path.posix.join(relative, "index.html"));
    }
  });
}
