import * as Sentry from "@sentry/node";
import { randomBytes } from "node:crypto";

let initialized = false;

export function sentryEnabled(): boolean {
  return Boolean(process.env.SENTRY_DSN);
}

export function initSentry(): boolean {
  if (initialized) return sentryEnabled();
  initialized = true;
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || "production",
    release: process.env.SENTRY_RELEASE || "indexwitness@1.0.0",
    tracesSampleRate: 1.0,
    beforeSend(event) {
      delete event.server_name;
      return event;
    },
  });
  return true;
}

export function newCallId(): string {
  return `call_${randomBytes(6).toString("hex")}`;
}

/**
 * Deep link to the trace waterfall. Sentry's trace view needs the project and
 * (optionally) the trace start time to find spans, so include both.
 */
export function traceUrl(traceId: string, startSec?: number): string | null {
  const org = process.env.SENTRY_ORG;
  if (!traceId || !sentryEnabled() || !(org || process.env.SENTRY_UI_URL)) return null;
  const base = (process.env.SENTRY_UI_URL || `https://${org}.sentry.io`).replace(/\/$/, "");
  const project = process.env.SENTRY_PROJECT_ID;
  if (!project) return `${base}/explore/traces/trace/${traceId}/`;
  const params = new URLSearchParams({
    project,
    source: "agent_monitoring",
    statsPeriod: "14d",
    tab: "ai-spans",
  });
  if (startSec && Number.isFinite(startSec)) params.set("timestamp", String(Math.floor(startSec)));
  return `${base}/explore/traces/trace/${traceId}/?${params.toString()}`;
}

export { Sentry };
