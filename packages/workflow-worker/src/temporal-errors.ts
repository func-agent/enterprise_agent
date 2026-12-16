import { ApplicationFailure } from '@temporalio/activity';
import { WorkflowRuntimeError } from '@eap/workflow-core';

export function withWorkflowErrorCodes<
  T extends Record<string, (...args: any[]) => unknown>,
>(activities: T): T {
  return Object.fromEntries(Object.entries(activities).map(([name, handler]) => [
    name,
    async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (error) {
        if (error instanceof WorkflowRuntimeError) {
          throw ApplicationFailure.nonRetryable(error.message, error.code);
        }
        throw error;
      }
    },
  ])) as T;
}
