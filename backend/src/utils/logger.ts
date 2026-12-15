import pino from "pino";
import { env } from "../config/env";

// pino-pretty uses worker threads which are not supported in serverless
// environments (Vercel). Guard against both NODE_ENV and VERCEL flags.
const isLocalDevelopment =
  env.NODE_ENV === "development" && !process.env.VERCEL;

export const logger = pino({
  redact: {
    paths: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]',
      "req.body", "password", "token", "refreshToken", "err.config.headers", "err.request"],
    remove: true,
  },
  level: env.NODE_ENV === "test" ? "silent" : "info",
  transport: isLocalDevelopment
    ? {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:standard",
        },
      }
    : undefined,
});
