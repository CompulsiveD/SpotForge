require("dotenv").config({ quiet: true });
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
  require("applicationinsights").setup(process.env.APPLICATIONINSIGHTS_CONNECTION_STRING)
    .setAutoCollectRequests(true).setAutoCollectDependencies(true).setAutoCollectExceptions(true).start();
}

import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import { readConfig } from "./config";
import { api } from "./routes/api";
import { initAzure } from "./services/azure";
import { HttpError, statusOf } from "./services/errors";
import { Jobs } from "./services/jobs";

function start() {
  const config = readConfig(process.env);
  if (config.auth.mode !== "none" && (!config.storage || !config.cosmosEndpoint)) throw new Error("STORAGE_ACCOUNT_NAME and COSMOS_ENDPOINT are required");
  initAzure(config);
  const jobs = new Jobs(config);
  const app = express();
  // Do not accept spoofable forwarding headers for unlock throttling.
  app.disable("x-powered-by");
  app.use((_req, res, next) => { res.set("X-Content-Type-Options", "nosniff"); next(); });
  app.use(cors({ methods: ["GET", "POST", "DELETE"], allowedHeaders: ["Content-Type", "Authorization"] }));
  app.use(express.json({ limit: "32kb" }));
  app.use("/api", api(config, jobs));
  app.use((_req, res) => { res.status(404).json({ error: "Not found" }); });
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    const code = statusOf(error);
    if (error instanceof HttpError) { res.status(error.status).json({ error: error.message }); return; }
    if (code === 412 || code === 409) { res.status(409).json({ error: "Concurrent update; retry with the latest status" }); return; }
    if (code === 404) { res.status(404).json({ error: "Resource not found" }); return; }
    if (code === 400 || code === 413) { res.status(code).json({ error: "Invalid request" }); return; }
    console.error("SpotForge request failed:", error instanceof Error ? error.name : "unknown", code || "");
    res.status(500).json({ error: "Internal server error" });
  };
  app.use(errors);
  app.listen(config.port, config.auth.mode === "none" ? "127.0.0.1" : "0.0.0.0", () => {
    jobs.start();
    console.log(`SpotForge API listening on port ${config.port}`);
  });
}
start();
