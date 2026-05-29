import { describe, expect, it } from "vitest";
import { createAlertPayload, labelsFromAlert, listParams, matchesFilters, normalizeBaseUrl, parseAlertId, priorityFromAlert, resolvePayload, silenceMatchers, silencePayload, statusFromAlert, subjectFromAlert, toIso } from "./index.js";

const config = {
  baseUrl: "https://alerts.example.test",
  apiBaseUrl: "https://alerts.example.test/api/v2",
  filters: ['service="api"'],
  receiver: "team-api",
  createdBy: "animus",
  silenceMinutes: 30,
};

const alert = {
  labels: {
    alertname: "HighErrorRate",
    service: "api",
    severity: "critical",
  },
  annotations: {
    summary: "High error rate",
    description: "API 5xx ratio is above threshold.",
  },
  receivers: [{ name: "team-api" }],
  fingerprint: "4a7067f1c2f61d7a",
  startsAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:05:00Z",
  endsAt: "2026-12-01T01:00:00Z",
  generatorURL: "https://prometheus.example.test/graph?g0.expr=up",
  status: {
    state: "active",
    silencedBy: [],
    inhibitedBy: [],
    mutedBy: [],
  },
};

describe("Alertmanager alert subject mapping", () => {
  it("normalizes base URLs and parses ids", () => {
    expect(normalizeBaseUrl("https://alerts.example/api/v2")).toEqual({ baseUrl: "https://alerts.example", apiBaseUrl: "https://alerts.example/api/v2" });
    expect(normalizeBaseUrl("https://alerts.example/")).toEqual({ baseUrl: "https://alerts.example", apiBaseUrl: "https://alerts.example/api/v2" });
    expect(parseAlertId("alertmanager.alert:4a7067f1c2f61d7a")).toBe("4a7067f1c2f61d7a");
    expect(parseAlertId("4a7067f1c2f61d7a")).toBe("4a7067f1c2f61d7a");
    expect(() => parseAlertId("bad/fingerprint")).toThrow(/expected id/);
  });

  it("maps statuses, labels, and priority", () => {
    expect(statusFromAlert(alert)).toBe("in-progress");
    expect(statusFromAlert({ ...alert, status: { ...alert.status, state: "unprocessed" } })).toBe("ready");
    expect(statusFromAlert({ ...alert, status: { ...alert.status, state: "suppressed", silencedBy: ["silence-1"] } })).toBe("blocked");
    expect(statusFromAlert({ ...alert, endsAt: "2020-01-01T00:00:00Z" })).toBe("done");
    expect(labelsFromAlert(alert)).toEqual(["alertname:HighErrorRate", "service:api", "severity:critical", "receiver:team-api"]);
    expect(priorityFromAlert(alert)).toBe(1);
  });

  it("builds list, create, resolve, and silence payloads", () => {
    expect(listParams(config)).toEqual({
      active: "true",
      silenced: "true",
      inhibited: "true",
      unprocessed: "true",
      filter: ['service="api"'],
      receiver: "team-api",
    });
    expect(createAlertPayload({
      kind: "alertmanager.alert",
      title: "Synthetic alert",
      description: "Created by Animus",
      url: "https://runbook.example.test",
      custom: {
        labels: { service: "worker", severity: "warning" },
        annotations: { dashboard: "https://grafana.example.test" },
      },
    }, new Date("2026-01-01T00:00:00Z"))).toEqual({
      labels: { alertname: "Synthetic_alert", service: "worker", severity: "warning" },
      annotations: { summary: "Synthetic alert", description: "Created by Animus", dashboard: "https://grafana.example.test" },
      startsAt: "2026-01-01T00:00:00.000Z",
      generatorURL: "https://runbook.example.test",
    });
    expect(resolvePayload(alert, new Date("2026-01-01T00:10:00Z"))).toMatchObject({ endsAt: "2026-01-01T00:10:00.000Z" });
    expect(silenceMatchers(alert)).toEqual([
      { name: "alertname", value: "HighErrorRate", isRegex: false, isEqual: true },
      { name: "service", value: "api", isRegex: false, isEqual: true },
      { name: "severity", value: "critical", isRegex: false, isEqual: true },
    ]);
    expect(silencePayload(config, alert, { status: "blocked", comment: "Investigating" }, new Date("2026-01-01T00:00:00Z"))).toEqual({
      matchers: silenceMatchers(alert),
      startsAt: "2026-01-01T00:00:00.000Z",
      endsAt: "2026-01-01T00:30:00.000Z",
      createdBy: "animus",
      comment: "Investigating",
    });
  });

  it("applies filters and dates", () => {
    expect(toIso("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00.000Z");
    expect(matchesFilters(config, alert, { labels_all: ["severity:critical"] })).toBe(true);
    expect(matchesFilters(config, alert, { labels_all: ["severity:warning"] })).toBe(false);
    expect(matchesFilters(config, alert, { status: ["ready"] })).toBe(false);
    expect(matchesFilters(config, alert, { updated_since: "2026-02-01T00:00:00.000Z" })).toBe(false);
  });

  it("emits required Animus subject fields", () => {
    expect(subjectFromAlert(config, alert)).toMatchObject({
      id: "alertmanager.alert:4a7067f1c2f61d7a",
      kind: "alertmanager.alert",
      title: "High error rate",
      description: "API 5xx ratio is above threshold.",
      native_status: "active",
      status: "in-progress",
      priority: 1,
      labels: ["alertname:HighErrorRate", "service:api", "severity:critical", "receiver:team-api"],
      url: "https://prometheus.example.test/graph?g0.expr=up",
    });
  });
});
