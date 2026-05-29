import { definePlugin, PluginKind, type Subject, type SubjectBackend, type SubjectCreateRequest, type SubjectListParams, type SubjectPatch, type SubjectStatus } from "@launchapp-dev/animus-plugin-sdk";

const NAME = "animus-subject-alertmanager";
const VERSION = "0.1.0";
const SUBJECT_KIND = "alertmanager.alert";

interface Config {
  baseUrl: string;
  apiBaseUrl: string;
  token?: string;
  username?: string;
  password?: string;
  filters: string[];
  receiver?: string;
  createdBy: string;
  silenceMinutes: number;
}

interface AlertmanagerReceiver {
  name: string;
}

interface AlertmanagerStatus {
  state: "unprocessed" | "active" | "suppressed" | string;
  silencedBy: string[];
  inhibitedBy: string[];
  mutedBy: string[];
}

interface AlertmanagerAlert {
  labels: Record<string, string>;
  annotations?: Record<string, string>;
  receivers?: AlertmanagerReceiver[];
  fingerprint?: string;
  startsAt?: string;
  updatedAt?: string;
  endsAt?: string;
  generatorURL?: string;
  status?: AlertmanagerStatus;
}

interface SilenceMatcher {
  name: string;
  value: string;
  isRegex: boolean;
  isEqual: boolean;
}

interface SilencePayload {
  id?: string;
  matchers: SilenceMatcher[];
  startsAt: string;
  endsAt: string;
  createdBy: string;
  comment: string;
}

type ListResponse = AlertmanagerAlert[];

function optionalEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw === "" ? undefined : raw;
}

function normalizeBaseUrl(raw: string): { baseUrl: string; apiBaseUrl: string } {
  const trimmed = raw.replace(/\/+$/, "");
  if (/\/api\/v2$/i.test(trimmed)) return { baseUrl: trimmed.replace(/\/api\/v2$/i, ""), apiBaseUrl: trimmed };
  return { baseUrl: trimmed, apiBaseUrl: `${trimmed}/api/v2` };
}

function readConfig(): Config {
  const baseUrl = optionalEnv("ALERTMANAGER_BASE_URL");
  if (!baseUrl) throw new Error("ALERTMANAGER_BASE_URL is required");
  const normalized = normalizeBaseUrl(baseUrl);
  const silenceMinutes = Number(optionalEnv("ALERTMANAGER_SILENCE_MINUTES") ?? "60");
  return {
    ...normalized,
    token: optionalEnv("ALERTMANAGER_TOKEN"),
    username: optionalEnv("ALERTMANAGER_USERNAME"),
    password: optionalEnv("ALERTMANAGER_PASSWORD"),
    filters: (optionalEnv("ALERTMANAGER_FILTER") ?? "").split(",").map((value) => value.trim()).filter(Boolean),
    receiver: optionalEnv("ALERTMANAGER_RECEIVER"),
    createdBy: optionalEnv("ALERTMANAGER_CREATED_BY") ?? "animus",
    silenceMinutes: Number.isFinite(silenceMinutes) && silenceMinutes > 0 ? silenceMinutes : 60,
  };
}

function alertId(fingerprint: string): string {
  return `${SUBJECT_KIND}:${fingerprint}`;
}

function parseAlertId(id: string): string {
  const raw = id.startsWith(`${SUBJECT_KIND}:`) ? id.slice(`${SUBJECT_KIND}:`.length) : id;
  if (/^[A-Za-z0-9:._-]+$/.test(raw)) return raw;
  throw new Error(`expected id '${SUBJECT_KIND}:<fingerprint>', got '${id}'`);
}

function toIso(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined;
}

function addMinutes(date: Date, minutes: number): string {
  return new Date(date.getTime() + minutes * 60_000).toISOString();
}

function compact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const input = objectValue(value);
  if (!input) return undefined;
  const output: Record<string, string> = {};
  for (const [key, raw] of Object.entries(input)) {
    const value = stringValue(raw);
    if (value !== undefined) output[key] = value;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function safeAlertName(title: string): string {
  return title.replace(/[^A-Za-z0-9_:]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "") || "AnimusAlert";
}

function createAlertPayload(params: SubjectCreateRequest, now = new Date()): AlertmanagerAlert {
  const custom = params.custom ?? {};
  const labels = {
    alertname: stringValue(custom.alertname) ?? safeAlertName(params.title),
    ...(stringRecord(custom.labels) ?? {}),
  };
  const annotations = compact({
    summary: stringValue(custom.summary) ?? params.title,
    description: stringValue(custom.description) ?? params.description,
    runbook_url: stringValue(custom.runbook_url),
    ...(stringRecord(custom.annotations) ?? {}),
  }) as Record<string, string>;
  const alert: AlertmanagerAlert = {
    labels,
    annotations,
    startsAt: stringValue(custom.startsAt) ?? stringValue(custom.starts_at) ?? now.toISOString(),
  };
  const endsAt = stringValue(custom.endsAt) ?? stringValue(custom.ends_at);
  const generatorURL = stringValue(custom.generatorURL) ?? stringValue(custom.generator_url) ?? params.url;
  if (endsAt) alert.endsAt = endsAt;
  if (generatorURL) alert.generatorURL = generatorURL;
  return alert;
}

function alertFingerprint(alert: AlertmanagerAlert): string {
  return alert.fingerprint ?? `synthetic:${Buffer.from(JSON.stringify(alert.labels)).toString("base64url").slice(0, 16)}`;
}

function isResolved(alert: AlertmanagerAlert, now = new Date()): boolean {
  const endsAt = toIso(alert.endsAt);
  return Boolean(endsAt && new Date(endsAt) <= now);
}

function statusFromAlert(alert: AlertmanagerAlert, now = new Date()): SubjectStatus {
  const state = alert.status?.state?.toLowerCase();
  if (isResolved(alert, now)) return "done";
  if (state === "suppressed" || (alert.status?.silencedBy?.length ?? 0) > 0 || (alert.status?.inhibitedBy?.length ?? 0) > 0) return "blocked";
  if (state === "unprocessed") return "ready";
  if (state === "active") return "in-progress";
  return "ready";
}

function priorityFromAlert(alert: AlertmanagerAlert): number | undefined {
  const severity = (alert.labels.severity ?? alert.labels.priority ?? "").toLowerCase();
  if (["critical", "page", "p1", "sev1"].includes(severity)) return 1;
  if (["warning", "warn", "p2", "sev2"].includes(severity)) return 3;
  if (["info", "informational", "p3", "p4"].includes(severity)) return 5;
  return undefined;
}

function labelsFromAlert(alert: AlertmanagerAlert): string[] {
  const labels = new Set<string>();
  for (const [key, value] of Object.entries(alert.labels)) labels.add(`${key}:${value}`);
  for (const receiver of alert.receivers ?? []) labels.add(`receiver:${receiver.name}`);
  for (const id of alert.status?.silencedBy ?? []) labels.add(`silenced:${id}`);
  for (const id of alert.status?.inhibitedBy ?? []) labels.add(`inhibited:${id}`);
  return [...labels];
}

function subjectUrl(config: Config, alert: AlertmanagerAlert): string {
  if (alert.generatorURL) return alert.generatorURL;
  const alertname = encodeURIComponent(alert.labels.alertname ?? "");
  return `${config.baseUrl}/#/alerts?filter=%7Balertname%3D%22${alertname}%22%7D`;
}

function subjectFromAlert(config: Config, alert: AlertmanagerAlert): Subject {
  const created = toIso(alert.startsAt) ?? toIso(alert.updatedAt) ?? new Date().toISOString();
  const updated = toIso(alert.updatedAt) ?? toIso(alert.endsAt) ?? created;
  return {
    id: alertId(alertFingerprint(alert)),
    kind: SUBJECT_KIND,
    title: alert.annotations?.summary ?? alert.labels.alertname ?? alertFingerprint(alert),
    description: alert.annotations?.description,
    status: statusFromAlert(alert),
    created_at: created,
    updated_at: updated,
    labels: labelsFromAlert(alert),
    url: subjectUrl(config, alert),
    native_status: alert.status?.state,
    priority: priorityFromAlert(alert),
    custom: {
      fingerprint: alert.fingerprint,
      labels: alert.labels,
      annotations: alert.annotations,
      receivers: alert.receivers,
      startsAt: alert.startsAt,
      updatedAt: alert.updatedAt,
      endsAt: alert.endsAt,
      generatorURL: alert.generatorURL,
      status: alert.status,
    },
  };
}

function matchesFilters(config: Config, alert: AlertmanagerAlert, params: SubjectListParams): boolean {
  const subject = subjectFromAlert(config, alert);
  if (params.status && params.status.length > 0 && !params.status.includes(subject.status)) return false;
  if (params.labels_all && !params.labels_all.every((label) => (subject.labels ?? []).includes(label))) return false;
  if (params.labels_any && params.labels_any.length > 0 && !params.labels_any.some((label) => (subject.labels ?? []).includes(label))) return false;
  if (params.updated_since && new Date(subject.updated_at) < new Date(params.updated_since)) return false;
  return true;
}

function listParams(config: Config): Record<string, string | string[] | undefined> {
  return {
    active: "true",
    silenced: "true",
    inhibited: "true",
    unprocessed: "true",
    filter: config.filters.length > 0 ? config.filters : undefined,
    receiver: config.receiver,
  };
}

function silenceMatchers(alert: AlertmanagerAlert): SilenceMatcher[] {
  return Object.entries(alert.labels).map(([name, value]) => ({ name, value, isRegex: false, isEqual: true }));
}

function silencePayload(config: Config, alert: AlertmanagerAlert, patch: SubjectPatch, now = new Date()): SilencePayload {
  const custom = patch.custom ?? {};
  return {
    id: stringValue(custom.silence_id),
    matchers: Array.isArray(custom.matchers) ? custom.matchers as SilenceMatcher[] : silenceMatchers(alert),
    startsAt: stringValue(custom.startsAt) ?? stringValue(custom.starts_at) ?? now.toISOString(),
    endsAt: stringValue(custom.endsAt) ?? stringValue(custom.ends_at) ?? addMinutes(now, config.silenceMinutes),
    createdBy: stringValue(custom.createdBy) ?? stringValue(custom.created_by) ?? config.createdBy,
    comment: patch.comment ?? stringValue(custom.comment) ?? `Silenced by ${NAME}`,
  };
}

function resolvePayload(alert: AlertmanagerAlert, now = new Date()): AlertmanagerAlert {
  return {
    labels: alert.labels,
    annotations: alert.annotations,
    startsAt: alert.startsAt,
    endsAt: now.toISOString(),
    generatorURL: alert.generatorURL,
  };
}

class AlertmanagerClient {
  constructor(private readonly config: Config) {}

  async request<T>(path: string, init: RequestInit = {}, params: Record<string, string | string[] | undefined> = {}): Promise<T> {
    const url = new URL(`${this.config.apiBaseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) url.searchParams.append(key, item);
    }
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (this.config.token) headers.set("Authorization", `Bearer ${this.config.token}`);
    if (!this.config.token && this.config.username && this.config.password) {
      headers.set("Authorization", `Basic ${Buffer.from(`${this.config.username}:${this.config.password}`).toString("base64")}`);
    }
    if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const response = await fetch(url, { ...init, headers });
    const text = await response.text();
    if (!response.ok) throw new Error(`Alertmanager API ${response.status} ${response.statusText}: ${text.slice(0, 500)}`);
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async list(): Promise<ListResponse> {
    return this.request<ListResponse>("/alerts", {}, listParams(this.config));
  }

  async get(fingerprint: string): Promise<AlertmanagerAlert | null> {
    const alerts = await this.list();
    return alerts.find((alert) => alert.fingerprint === fingerprint) ?? null;
  }

  async postAlert(alert: AlertmanagerAlert): Promise<void> {
    await this.request<void>("/alerts", {
      method: "POST",
      body: JSON.stringify([alert]),
    });
  }

  async create(params: SubjectCreateRequest): Promise<AlertmanagerAlert> {
    const alert = createAlertPayload(params);
    await this.postAlert(alert);
    return alert;
  }

  async createSilence(alert: AlertmanagerAlert, patch: SubjectPatch): Promise<void> {
    await this.request<Record<string, string>>("/silences", {
      method: "POST",
      body: JSON.stringify(silencePayload(this.config, alert, patch)),
    });
  }

  async update(id: string, patch: SubjectPatch): Promise<AlertmanagerAlert | null> {
    const alert = await this.get(parseAlertId(id));
    if (!alert) return null;
    if (patch.status === "blocked" || patch.custom?.silence === true) {
      await this.createSilence(alert, patch);
      return this.get(parseAlertId(id)) ?? alert;
    }
    if (patch.status === "done" || patch.status === "cancelled" || patch.custom?.resolve === true) {
      const resolved = resolvePayload(alert);
      await this.postAlert(resolved);
      return resolved;
    }
    return alert;
  }
}

function buildBackend(): SubjectBackend {
  let cached: { client: AlertmanagerClient; config: Config } | null = null;
  const runtime = (): { client: AlertmanagerClient; config: Config } => {
    if (!cached) {
      const config = readConfig();
      cached = { client: new AlertmanagerClient(config), config };
    }
    return cached;
  };
  return {
    async list(params) {
      const { client, config } = runtime();
      const result = await client.list();
      return {
        subjects: result.filter((alert) => matchesFilters(config, alert, params)).map((alert) => subjectFromAlert(config, alert)),
        next_cursor: null,
        fetched_at: new Date().toISOString(),
      };
    },
    async get(params) {
      const { client, config } = runtime();
      const alert = await client.get(parseAlertId(params.id));
      return alert ? subjectFromAlert(config, alert) : null;
    },
    async create(params) {
      const { client, config } = runtime();
      return subjectFromAlert(config, await client.create(params));
    },
    async update(params) {
      const { client, config } = runtime();
      const alert = await client.update(params.id, params.patch);
      if (!alert) throw new Error(`alert not found: ${params.id}`);
      return subjectFromAlert(config, alert);
    },
    async status(params) {
      const { client, config } = runtime();
      const alert = await client.update(params.id, { status: params.status });
      if (!alert) throw new Error(`alert not found: ${params.id}`);
      return subjectFromAlert(config, alert);
    },
    schema() {
      return {
        kinds: [SUBJECT_KIND],
        status_values: ["ready", "in-progress", "blocked", "done", "cancelled"],
        supports_watch: false,
        supports_create: true,
        supports_pagination: false,
        native_status_values: ["unprocessed", "active", "suppressed", "resolved"],
        status_dispatch_hints: [
          { native_status: "unprocessed", status: "ready" },
          { native_status: "active", status: "in-progress" },
          { native_status: "suppressed", status: "blocked" },
          { native_status: "resolved", status: "done" },
        ],
        custom_fields: ["fingerprint", "labels", "annotations", "receivers", "startsAt", "updatedAt", "endsAt", "generatorURL", "status"],
      };
    },
    async health() {
      try {
        const { client } = runtime();
        await client.request<Record<string, unknown>>("/status");
        return { status: "healthy", uptime_ms: null, memory_usage_bytes: null, last_error: null };
      } catch (err) {
        return { status: "unhealthy", uptime_ms: null, memory_usage_bytes: null, last_error: String(err) };
      }
    },
  };
}

export { AlertmanagerClient, createAlertPayload, labelsFromAlert, listParams, matchesFilters, normalizeBaseUrl, parseAlertId, priorityFromAlert, resolvePayload, silenceMatchers, silencePayload, statusFromAlert, subjectFromAlert, toIso };

const plugin = definePlugin({
  kind: PluginKind.SubjectBackend,
  name: NAME,
  version: VERSION,
  description: "Prometheus Alertmanager alerts subject backend plugin for Animus",
  subject_kinds: [SUBJECT_KIND],
  env_required: [
    { name: "ALERTMANAGER_BASE_URL", description: "Alertmanager base URL or API v2 base URL, for example http://localhost:9093.", required: true },
    { name: "ALERTMANAGER_TOKEN", description: "Optional bearer token for Alertmanager API requests.", required: false, sensitive: true },
    { name: "ALERTMANAGER_USERNAME", description: "Optional basic auth username.", required: false },
    { name: "ALERTMANAGER_PASSWORD", description: "Optional basic auth password.", required: false, sensitive: true },
    { name: "ALERTMANAGER_FILTER", description: "Optional Alertmanager matcher filter, repeat values separated by commas.", required: false },
    { name: "ALERTMANAGER_RECEIVER", description: "Optional receiver regex filter for list calls.", required: false },
    { name: "ALERTMANAGER_CREATED_BY", description: "Created-by value used for silences created through Animus.", required: false },
    { name: "ALERTMANAGER_SILENCE_MINUTES", description: "Default silence duration in minutes for blocked status updates. Defaults to 60.", required: false },
  ],
  impl: buildBackend(),
});

function isDirectRun(): boolean {
  const entry = process.argv[1] ?? "";
  return entry.endsWith("index.cjs") || entry.endsWith("index.js") || entry.endsWith(NAME);
}

if (isDirectRun()) {
  plugin.run().catch((err) => {
    process.stderr.write(`[${NAME}] fatal: ${String(err)}\n`);
    process.exit(1);
  });
}
