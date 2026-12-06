import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { startBackgroundTasks } from "./background";
import { startAiBotEngine } from "./ai-bot";
import { setupWebSocket } from "./websocket";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

const app = express();
app.disable("x-powered-by");
const httpServer = createServer(app);

// Security middleware
app.use(helmet({
  contentSecurityPolicy: false,
  // helmet's default "no-referrer" hid our domain from embedded widgets; TradingView uses the
  // embedding origin to serve its real-time feed (otherwise it falls back to "Indicative data"
  // and its live websocket fails). Browser-standard policy: only the origin is sent cross-site.
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  // Google sign-in opens a pop-up that must report back to this page; "same-origin" would cut that link.
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
}));

app.use((_req, res, next) => {
  res.setHeader("X-XSS-Protection", "1; mode=block");
  next();
});

// Fast-path health probes for Render edge proxy
app.get("/health", (_req, res) => res.status(200).json({ status: "ok", service: "HTC Trading Platform", timestamp: Date.now(), uptime: process.uptime() }));
app.get("/ping", (_req, res) => res.status(200).send("pong"));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === "test" ? 100 : 5000, // 100 in test mode, 5000 in dev/prod
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // In test environment, isolate rate limit tests to /api/instruments
    return process.env.NODE_ENV === "test" && !req.originalUrl.startsWith("/api/instruments");
  }
});
app.use("/api", limiter);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false, limit: "1mb" }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api") && path !== "/api/instruments" && path !== "/ping" && path !== "/health") {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        try {
          const str = typeof capturedJsonResponse === "string" ? capturedJsonResponse : JSON.stringify(capturedJsonResponse);
          logLine += str.length > 100 ? ` :: [${str.slice(0, 80)}... (${str.length} bytes)]` : ` :: ${str}`;
        } catch {
          logLine += ` :: [Object]`;
        }
      }
      log(logLine);
    }
  });

  next();
});

export const initAppPromise = (async () => {
  try {
    log(`Initializing Institutional AI Trading Engine [Fast Boot]...`);
    const { runMigrations } = await import("./db");
    const { storage } = await import("./storage");

    // In test mode, initialize DB synchronously so test cases can query immediately
    if (process.env.NODE_ENV === "test") {
      await runMigrations();
      await registerRoutes(httpServer, app);
      await storage.seed();
      return;
    }

    // PHASE 1: Immediate Route & Static Readiness (before DB roundtrips so Render wake probe never times out)
    await registerRoutes(httpServer, app);

    // Setup WebSocket server
    const wsManager = setupWebSocket(httpServer);
    httpServer.on('upgrade', (req, socket, head) => {
      const url = req.url || '';
      const pathname = url.split('?')[0];
      if (pathname === '/ws' || pathname === '/ws/') {
        wsManager.handleUpgrade(req, socket, head);
      }
    });

    if (process.env.NODE_ENV === "production") {
      serveStatic(app);
    } else {
      const { setupVite } = await import("./vite");
      await setupVite(httpServer, app);
    }

    // PHASE 2: Explicit 0.0.0.0 Port Binding FIRST (Prevents 502/504/wake timeout on Render edge proxy)
    const port = parseInt(process.env.PORT || "3000", 10);
    const host = "0.0.0.0";
    httpServer.keepAliveTimeout = 65000;
    httpServer.headersTimeout = 66000;
    if (!process.env.VERCEL) {
      await new Promise<void>((resolve) => {
        httpServer.listen(port, host, () => {
          log(`serving on http://${host}:${port} [Ready for traffic]`);
          resolve();
        });
      });
    }

    // PHASE 3: Asynchronous DB Migrations, Seed & Background Engines (non-blocking)
    setTimeout(async () => {
      try {
        log("Synchronizing institutional database schema...");
        await runMigrations();
        await storage.seed();
        startBackgroundTasks();
        startAiBotEngine();
        if (!process.env.VERCEL) {
          const { startCandleOpenScheduler } = await import("./routes/ai.routes");
          startCandleOpenScheduler();
        }

         // Auto-start Python AI engine if available on localhost
         try {
           const { spawn } = await import("child_process");
           const fs = await import("fs");
           const path = await import("path");
           const configuredPyUrl = process.env.PYTHON_AI_URL || "";
           const isRemotePy = configuredPyUrl && !configuredPyUrl.includes("127.0.0.1") && !configuredPyUrl.includes("localhost");
           // Legacy Python service is retired from the live path (the validated model runs in TypeScript).
           // It only starts when explicitly requested, never by default.
           const wantLocalPython = process.env.ENABLE_LOCAL_PYTHON === "true" || process.env.ENABLE_LOCAL_PYTHON_ON_RENDER === "true";

           if (!isRemotePy && wantLocalPython) {
             let pythonBin = process.env.PYTHON_BIN;
             if (!pythonBin) {
               const localVenv = path.resolve(process.cwd(), "python-ai/venv/bin/python");
               pythonBin = fs.existsSync(localVenv) ? localVenv : "python3";
             }
             const scriptPath = path.resolve(process.cwd(), "python-ai/api.py");
             const reqPath = path.resolve(process.cwd(), "python-ai/requirements.txt");

             if (fs.existsSync(scriptPath)) {
               const pyPort = process.env.PYTHON_PORT || "8008";
               const launchPython = (allowBootstrap: boolean) => {
                 let stderrTail = "";
                 const child = spawn(pythonBin!, [scriptPath], {
                   stdio: ["ignore", "pipe", "pipe"],
                   detached: true,
                   env: { ...process.env, PORT: pyPort, PYTHON_PORT: pyPort }
                 });
                 child.stderr?.on("data", (chunk: Buffer) => {
                   stderrTail = (stderrTail + chunk.toString()).slice(-1200);
                   (globalThis as any).__pythonAiDiagnostics = stderrTail.trim();
                 });
                 child.on("error", (err: Error) => {
                   (globalThis as any).__pythonAiDiagnostics = `spawn error (${pythonBin}): ${err.message}`;
                   console.error("[Python AI Spawn Error]", err.message);
                 });
                 child.on("exit", (code: number | null) => {
                   if (code && code !== 0) {
                     (globalThis as any).__pythonAiDiagnostics = `exit(${code}): ${stderrTail.trim()}`;
                     console.error(`[Python AI] exited with code ${code}: ${stderrTail.slice(-300)}`);
                     if (allowBootstrap && stderrTail.includes("No module named") && fs.existsSync(reqPath)) {
                       log("Bootstrapping missing python-ai runtime packages asynchronously...");
                       const pipProc = spawn(pythonBin!, ["-m", "pip", "install", "--no-cache-dir", "--user", "-r", reqPath], {
                         stdio: ["ignore", "ignore", "pipe"]
                       });
                       let pipErr = "";
                       pipProc.stderr?.on("data", (d: Buffer) => { pipErr = (pipErr + d.toString()).slice(-600); });
                       pipProc.on("exit", (pipCode: number | null) => {
                         if (pipCode === 0) {
                           launchPython(false);
                         } else {
                           (globalThis as any).__pythonAiDiagnostics = `bootstrap exit(${pipCode}): ${pipErr.trim()}`;
                         }
                       });
                     }
                   }
                 });
                 child.unref();
                 log(`Python AI FastAPI service auto-started on port ${pyPort} via ${pythonBin}.`);
               };

               fetch(`http://127.0.0.1:${pyPort}/health`, { signal: AbortSignal.timeout(1500) }).then(res => {
                 if (!res.ok) throw new Error("Not Python AI service");
               }).catch(() => {
                 launchPython(true);
               });
             }
           }
         } catch (pyErr) {
           console.error("[Python AI Launcher Error]", pyErr);
         }

         log("Institutional background engines active.");

          // PHASE 4: Market Sync - Moved to background with delay
          setTimeout(async () => {
            try {
              const { isGlobalMarketOpen } = await import("../shared/market-hours");
              const { instruments, latestPrices } = await import("../shared/schema");
              const { eq } = await import("drizzle-orm");
              const { db } = await import("./db");
              
              // Batch update for better performance
              const updates: Promise<any>[] = [];
              const allInsts = await db.select().from(instruments);
              
              for (const inst of allInsts) {
                const isOpen = isGlobalMarketOpen(inst.assetClass, inst.symbol);
                let updateData: any = { isOpen, asOf: new Date() };
                
                // Preserve real DB prices and let live background feeds update them

                updates.push(
                  db.update(latestPrices)
                    .set(updateData)
                    .where(eq(latestPrices.instrumentId, inst.id))
                );
              }
              
              await Promise.all(updates);
              log("Institutional market status & prices synchronized.");
            } catch (syncErr) {
              console.error("[Sync Error]", syncErr);
            }
          }, 2000); // Delay to not block startup
        } catch (error) {
          console.error("[Background Init Error]", error);
        }
      }, 300); // Run migrations, seed, and background engines asynchronously immediately after port bind
    } catch (error: any) {
    console.error(`[Critical Error] Startup failed:`, error);
    // CRITICAL: Always return the error details for structural debugging
    app.all("/api/*path", (_req, res) => {
      res.status(500).json({ 
        message: "Initialization Failed", 
        error: error.message || String(error),
        stack: error.stack || null
      });
    });
  }

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    // Detailed production logging for faster troubleshooting
    console.error(`[Fatal Error] ${status} - ${message}`);
    if (err.stack) console.error(err.stack);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ 
      message: process.env.NODE_ENV === "production" ? "Internal Server Error" : message,
      error: process.env.NODE_ENV === "production" ? undefined : err.toString()
    });
  });

  // Vercel Export Guard
  if (process.env.VERCEL) {
    log(`Exporting app for Vercel runtime`);
  }
})();

export { app };
export default app;
