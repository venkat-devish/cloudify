import type { AwsResourceType, TopologyNode } from "../types";

/**
 * Per-resource telemetry profile: which Datadog AWS-integration metrics matter for each
 * node type, and which of them get a monitor. The same definitions drive the canvas overlay,
 * the monitor list and incident detection.
 */

export type MetricKey =
  | "requests"
  | "errorPct"
  | "latencyMs"
  | "throttles"
  | "depth"
  | "ageSec"
  | "failed"
  | "cpuPct"
  | "connections";

export interface MetricSpec {
  key: MetricKey;
  label: string;
  unit: string;
  /** Datadog metric query fragment, `{scope}` is replaced by the resource tag scope. */
  ddQuery: (scope: string) => string;
}

export interface MonitorSpec {
  metric: MetricKey;
  /** Short human title, e.g. "error rate". */
  title: string;
  warning: number;
  critical: number;
  window: "last_5m" | "last_10m" | "last_15m";
  /** Datadog monitor query aggregation prefix. */
  aggregation: "avg" | "sum" | "max";
}

export interface ResourceProfile {
  /** Datadog tag key for this resource in the AWS integration. */
  tagKey: string;
  /** Metric shown as the big number + sparkline on the canvas card. */
  primary: MetricKey;
  metrics: MetricSpec[];
  monitors: MonitorSpec[];
}

const requests = (label: string, metric: string, unit = "/min"): MetricSpec => ({
  key: "requests",
  label,
  unit,
  ddQuery: (s) => (unit === "/min" ? `sum:${metric}{${s}}.as_rate() * 60` : `sum:${metric}{${s}}`),
});

export const PROFILES: Partial<Record<AwsResourceType, ResourceProfile>> = {
  aws_lambda_function: {
    tagKey: "functionname",
    primary: "latencyMs",
    metrics: [
      requests("Invocations", "aws.lambda.invocations"),
      {
        key: "errorPct",
        label: "Error rate",
        unit: "%",
        ddQuery: (s) =>
          `sum:aws.lambda.errors{${s}}.as_count() / sum:aws.lambda.invocations{${s}}.as_count() * 100`,
      },
      { key: "latencyMs", label: "p99 duration", unit: "ms", ddQuery: (s) => `p99:aws.lambda.enhanced.duration{${s}}` },
      { key: "throttles", label: "Throttles", unit: "/min", ddQuery: (s) => `sum:aws.lambda.throttles{${s}}.as_rate() * 60` },
    ],
    monitors: [
      { metric: "errorPct", title: "error rate", warning: 2, critical: 5, window: "last_5m", aggregation: "sum" },
      { metric: "throttles", title: "throttling", warning: 20, critical: 100, window: "last_5m", aggregation: "avg" },
      { metric: "latencyMs", title: "p99 duration", warning: 800, critical: 1500, window: "last_10m", aggregation: "avg" },
    ],
  },
  aws_sqs_queue: {
    tagKey: "queuename",
    primary: "depth",
    metrics: [
      requests("Messages sent", "aws.sqs.number_of_messages_sent"),
      {
        key: "depth",
        label: "Visible messages",
        unit: "",
        ddQuery: (s) => `avg:aws.sqs.approximate_number_of_messages_visible{${s}}`,
      },
      {
        key: "ageSec",
        label: "Oldest message",
        unit: "s",
        ddQuery: (s) => `max:aws.sqs.approximate_age_of_oldest_message{${s}}`,
      },
    ],
    monitors: [
      { metric: "depth", title: "backlog", warning: 500, critical: 2000, window: "last_5m", aggregation: "avg" },
      { metric: "ageSec", title: "oldest message age", warning: 120, critical: 300, window: "last_10m", aggregation: "max" },
    ],
  },
  aws_sns_topic: {
    tagKey: "topicname",
    primary: "requests",
    metrics: [
      requests("Published", "aws.sns.number_of_messages_published"),
      {
        key: "failed",
        label: "Failed deliveries",
        unit: "/min",
        ddQuery: (s) => `sum:aws.sns.number_of_notifications_failed{${s}}.as_rate() * 60`,
      },
    ],
    monitors: [{ metric: "failed", title: "failed deliveries", warning: 10, critical: 50, window: "last_5m", aggregation: "avg" }],
  },
  aws_s3_bucket: {
    tagKey: "bucketname",
    primary: "requests",
    metrics: [
      requests("Requests", "aws.s3.all_requests"),
      {
        key: "errorPct",
        label: "5xx rate",
        unit: "%",
        ddQuery: (s) => `sum:aws.s3.5xx_errors{${s}}.as_count() / sum:aws.s3.all_requests{${s}}.as_count() * 100`,
      },
      { key: "latencyMs", label: "First byte", unit: "ms", ddQuery: (s) => `avg:aws.s3.first_byte_latency{${s}}` },
    ],
    monitors: [{ metric: "errorPct", title: "5xx rate", warning: 1, critical: 3, window: "last_5m", aggregation: "sum" }],
  },
  aws_dynamodb_table: {
    tagKey: "tablename",
    primary: "latencyMs",
    metrics: [
      requests("Writes", "aws.dynamodb.consumed_write_capacity_units", " WCU"),
      {
        key: "latencyMs",
        label: "Request latency",
        unit: "ms",
        ddQuery: (s) => `avg:aws.dynamodb.successful_request_latency{${s}}`,
      },
      { key: "throttles", label: "Throttled", unit: "/min", ddQuery: (s) => `sum:aws.dynamodb.throttled_requests{${s}}.as_rate() * 60` },
    ],
    monitors: [
      { metric: "throttles", title: "throttled requests", warning: 10, critical: 50, window: "last_5m", aggregation: "avg" },
      { metric: "latencyMs", title: "latency", warning: 25, critical: 60, window: "last_10m", aggregation: "avg" },
    ],
  },
  aws_apigatewayv2_api: {
    tagKey: "apiname",
    primary: "latencyMs",
    metrics: [
      requests("Requests", "aws.apigateway.count"),
      {
        key: "errorPct",
        label: "5xx rate",
        unit: "%",
        ddQuery: (s) => `sum:aws.apigateway.5xx{${s}}.as_count() / sum:aws.apigateway.count{${s}}.as_count() * 100`,
      },
      { key: "latencyMs", label: "p99 latency", unit: "ms", ddQuery: (s) => `p99:aws.apigateway.latency{${s}}` },
    ],
    monitors: [
      { metric: "errorPct", title: "5xx rate", warning: 1, critical: 5, window: "last_5m", aggregation: "sum" },
      { metric: "latencyMs", title: "p99 latency", warning: 1000, critical: 2000, window: "last_10m", aggregation: "avg" },
    ],
  },
  aws_lb: {
    tagKey: "loadbalancer",
    primary: "latencyMs",
    metrics: [
      requests("Requests", "aws.applicationelb.request_count"),
      {
        key: "errorPct",
        label: "5xx rate",
        unit: "%",
        ddQuery: (s) =>
          `sum:aws.applicationelb.httpcode_target_5xx{${s}}.as_count() / sum:aws.applicationelb.request_count{${s}}.as_count() * 100`,
      },
      { key: "latencyMs", label: "Target response", unit: "ms", ddQuery: (s) => `avg:aws.applicationelb.target_response_time.average{${s}}` },
    ],
    monitors: [
      { metric: "errorPct", title: "5xx rate", warning: 1, critical: 5, window: "last_5m", aggregation: "sum" },
      { metric: "latencyMs", title: "target response time", warning: 800, critical: 1500, window: "last_10m", aggregation: "avg" },
    ],
  },
  aws_db_instance: {
    tagKey: "dbinstanceidentifier",
    primary: "cpuPct",
    metrics: [
      { key: "cpuPct", label: "CPU", unit: "%", ddQuery: (s) => `avg:aws.rds.cpuutilization{${s}}` },
      { key: "connections", label: "Connections", unit: "", ddQuery: (s) => `avg:aws.rds.database_connections{${s}}` },
      { key: "latencyMs", label: "Read latency", unit: "ms", ddQuery: (s) => `avg:aws.rds.read_latency{${s}}` },
    ],
    monitors: [{ metric: "cpuPct", title: "CPU", warning: 70, critical: 90, window: "last_15m", aggregation: "avg" }],
  },
  aws_cloudfront_distribution: {
    tagKey: "distributionid",
    primary: "requests",
    metrics: [
      requests("Requests", "aws.cloudfront.requests"),
      { key: "errorPct", label: "5xx rate", unit: "%", ddQuery: (s) => `avg:aws.cloudfront.5xx_error_rate{${s}}` },
    ],
    monitors: [{ metric: "errorPct", title: "5xx rate", warning: 1, critical: 5, window: "last_5m", aggregation: "avg" }],
  },
  aws_cognito_user_pool: {
    tagKey: "userpool",
    primary: "requests",
    metrics: [
      requests("Sign-ins", "aws.cognito.sign_in_successes"),
      { key: "throttles", label: "Throttles", unit: "/min", ddQuery: (s) => `sum:aws.cognito.sign_in_throttles{${s}}.as_rate() * 60` },
    ],
    monitors: [{ metric: "throttles", title: "sign-in throttles", warning: 5, critical: 25, window: "last_5m", aggregation: "avg" }],
  },
  external_client: {
    tagKey: "service",
    primary: "requests",
    metrics: [requests("User requests", "trace.http.request.hits")],
    monitors: [],
  },
};

export function profileFor(type: AwsResourceType): ResourceProfile | undefined {
  return PROFILES[type];
}

export function metricSpec(type: AwsResourceType, key: MetricKey): MetricSpec | undefined {
  return profileFor(type)?.metrics.find((m) => m.key === key);
}

export function formatMetric(value: number, unit: string): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (unit === "ms" && abs >= 1000) return `${(value / 1000).toFixed(2)}s`;
  let num: string;
  if (abs >= 10_000) num = `${(value / 1000).toFixed(0)}k`;
  else if (abs >= 1000) num = `${(value / 1000).toFixed(1)}k`;
  else if (abs >= 100) num = value.toFixed(0);
  else if (abs >= 10) num = value.toFixed(unit === "%" ? 1 : 0);
  else num = value.toFixed(unit === "%" || unit === "ms" ? 1 : abs < 1 && abs > 0 ? 1 : 0);
  if (unit === "%" || unit === "ms" || unit === "s") return `${num}${unit}`;
  return unit ? `${num}${unit}` : num;
}

/** Stable Terraform identifier, matching the mock backend's resource keys. */
export function tfResourceKey(n: Pick<TopologyNode, "type" | "name">): string {
  return n.type.replace(/^aws_/, "") + "_" + n.name.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function slug(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
}
