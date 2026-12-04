import type { WorkflowAuditContext } from '../audit/service.js';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseWorkflowAuditContext(input: {
  workflowId?: unknown;
  runId?: unknown;
  nodeId?: unknown;
}): WorkflowAuditContext | undefined {
  const values = [input.workflowId, input.runId, input.nodeId];
  if (values.every((value) => value === undefined)) return undefined;
  if (values.some((value) => typeof value !== 'string' || !IDENTIFIER.test(value))) {
    throw new TypeError('workflow_id、workflow_run_id、workflow_node_id 必须同时提供，且为 1–128 位安全标识符');
  }
  return {
    workflowId: input.workflowId as string,
    runId: input.runId as string,
    nodeId: input.nodeId as string,
  };
}

export function workflowContextFromHeaders(headers: Record<string, unknown>): WorkflowAuditContext | undefined {
  return parseWorkflowAuditContext({
    workflowId: headers['x-eap-workflow-id'],
    runId: headers['x-eap-workflow-run'],
    nodeId: headers['x-eap-workflow-node'],
  });
}
