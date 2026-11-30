import type { Topology } from "./types";

/** Reference event-driven stack shown on the landing page insights panel. */
export const LANDING_SAMPLE_TOPOLOGY: Topology = {
  projectName: "orders-pipeline",
  terraformCoreVersion: "1.5.0",
  awsProviderVersion: "5.0",
  nodes: [
    { id: "n-1", type: "aws_sns_topic", name: "orders-topic" },
    { id: "n-2", type: "aws_sqs_queue", name: "orders-queue" },
    { id: "n-3", type: "aws_lambda_function", name: "process-order", config: { runtime: "nodejs20.x" } },
    { id: "n-4", type: "aws_s3_bucket", name: "order-artifacts" },
    { id: "n-5", type: "aws_apigatewayv2_api", name: "orders-api" },
  ],
  edges: [
    { id: "e-1", source: "n-1", target: "n-2", kind: "sns_to_sqs" },
    { id: "e-2", source: "n-2", target: "n-3", kind: "sqs_to_lambda" },
    { id: "e-3", source: "n-3", target: "n-4", kind: "lambda_to_s3" },
  ],
};

/**
 * Two flows that share nothing but the on-call rotation: a synchronous order API and an
 * async fulfilment pipeline. Used by the live observability console when no diagram is passed in.
 */
export const OBSERVE_SAMPLE_TOPOLOGY: Topology = {
  projectName: "orders-platform",
  terraformCoreVersion: "1.5.0",
  awsProviderVersion: "5.0",
  nodes: [
    { id: "n-1", type: "external_client", name: "mobile-app", positionX: 0, positionY: 0 },
    { id: "n-2", type: "aws_apigatewayv2_api", name: "orders-api", positionX: 262, positionY: 0 },
    { id: "n-3", type: "aws_lambda_function", name: "create-order", positionX: 524, positionY: 0, config: { runtime: "nodejs20.x" } },
    { id: "n-4", type: "aws_dynamodb_table", name: "orders-table", positionX: 786, positionY: 0, config: { billingMode: "PROVISIONED" } },
    { id: "n-5", type: "external_client", name: "partner-webhooks", positionX: 0, positionY: 240 },
    { id: "n-6", type: "aws_sns_topic", name: "order-events", positionX: 262, positionY: 240 },
    { id: "n-7", type: "aws_sqs_queue", name: "fulfilment-queue", positionX: 524, positionY: 240 },
    {
      id: "n-8",
      type: "aws_lambda_function",
      name: "fulfil-order",
      positionX: 786,
      positionY: 240,
      config: { runtime: "nodejs20.x", reservedConcurrency: 10 },
    },
    { id: "n-9", type: "aws_s3_bucket", name: "shipping-labels", positionX: 1048, positionY: 240 },
  ],
  edges: [
    { id: "e-1", source: "n-1", target: "n-2", kind: "client_to_api" },
    { id: "e-2", source: "n-2", target: "n-3", kind: "api_to_lambda" },
    { id: "e-3", source: "n-3", target: "n-4", kind: "lambda_to_dynamodb" },
    { id: "e-4", source: "n-5", target: "n-6", kind: "client_to_sns" },
    { id: "e-5", source: "n-6", target: "n-7", kind: "sns_to_sqs" },
    { id: "e-6", source: "n-7", target: "n-8", kind: "sqs_to_lambda" },
    { id: "e-7", source: "n-8", target: "n-9", kind: "lambda_to_s3" },
  ],
};
