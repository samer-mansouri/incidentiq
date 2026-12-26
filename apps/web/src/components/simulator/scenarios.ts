import type { ScenarioId } from "@/types/api";

export interface ScenarioParameter {
  name: string;
  label: string;
  unit?: string;
  min: number;
  max: number;
  step?: number;
  initial: number;
}

export interface Scenario {
  id: ScenarioId;
  name: string;
  summary: string;
  /** What an operator should expect to see in telemetry. */
  signal: string;
  services: string[];
  parameters: ScenarioParameter[];
  duration: number;
}

const statusCode = (initial = 503): ScenarioParameter => ({ name: "status_code", label: "HTTP status returned", min: 500, max: 599, initial });

/** Limits match the simulation controller, which validates every request again. */
export const SCENARIOS: Scenario[] = [
  { id: "S01", name: "Payment outage", summary: "Payment authorization fails for every request.", signal: "5xx on payment, then on order and gateway", services: ["payment"], parameters: [statusCode()], duration: 120 },
  {
    id: "S02",
    name: "Slow inventory",
    summary: "Inventory answers correctly but late.",
    signal: "Rising p95 on inventory and everything that calls it",
    services: ["inventory"],
    parameters: [{ name: "latency_ms", label: "Added latency", unit: "ms", min: 50, max: 10_000, step: 50, initial: 1500 }],
    duration: 120,
  },
  { id: "S03", name: "Database errors", summary: "Queries fail as if the database were unreachable.", signal: "5xx on the chosen service", services: ["inventory", "order"], parameters: [statusCode()], duration: 120 },
  {
    id: "S04",
    name: "Connection pool contention",
    summary: "Too few connections make requests wait, then time out.",
    signal: "Latency first, then intermittent 5xx under load",
    services: ["inventory", "order"],
    parameters: [
      { name: "max_concurrent", label: "Connections", min: 1, max: 20, initial: 2 },
      { name: "acquire_timeout_ms", label: "Acquire timeout", unit: "ms", min: 10, max: 5000, step: 10, initial: 250 },
      { name: "hold_ms", label: "Hold time", unit: "ms", min: 0, max: 5000, step: 10, initial: 400 },
    ],
    duration: 120,
  },
  {
    id: "S05",
    name: "Session cache unavailable",
    summary: "Auth loses its cache and uses a slower store.",
    signal: "Cache warnings and slower token checks on auth",
    services: ["auth"],
    parameters: [{ name: "fallback_latency_ms", label: "Fallback latency", unit: "ms", min: 0, max: 10_000, step: 50, initial: 400 }],
    duration: 120,
  },
  {
    id: "S09",
    name: "Brief blip",
    summary: "A burst of failures shorter than the detector's threshold.",
    signal: "A short spike that should not open an incident",
    services: ["payment", "inventory", "order", "auth"],
    parameters: [{ name: "burst_ms", label: "Burst length", unit: "ms", min: 100, max: 4000, step: 100, initial: 2000 }],
    duration: 30,
  },
  {
    id: "S10",
    name: "Telemetry loss",
    summary: "Services stay healthy but their telemetry is dropped.",
    signal: "Gaps in charts without any failures",
    services: ["collector"],
    parameters: [{ name: "drop_rate", label: "Share dropped (0.1 to 1)", min: 0.1, max: 1, step: 0.1, initial: 1 }],
    duration: 60,
  },
  { id: "S00", name: "Healthy baseline", summary: "No fault. Records a clean run for comparison.", signal: "Steady traffic and no incident", services: ["gateway"], parameters: [], duration: 60 },
];
