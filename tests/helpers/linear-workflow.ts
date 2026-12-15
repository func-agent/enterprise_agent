import {
  createWorkflowActivities,
  type WorkflowActivities,
} from '../../packages/workflow-worker/src/activities.js';
import {
  InMemoryWorkflowConcurrencyPort,
  WorkflowRuntime,
  WorkflowRuntimeError,
  topologicalOrder,
  type WorkflowConcurrencyPort,
} from '@eap/workflow-core';
import type {
  GatewayClient,
  WorkflowApprovalPort,
  WorkflowExecutionContext,
} from '../../packages/agent-core/src/index.js';
import type {
  MetadataStore,
  WorkflowRunRecord,
} from '../../packages/platform-core/src/index.js';

interface LinearWorkflowOptions {
  store: MetadataStore;
  runtime: WorkflowRuntime;
  gateway: GatewayClient;
  hitl: WorkflowApprovalPort;
  executionContextForRun(run: WorkflowRunRecord): Promise<WorkflowExecutionContext>;
  concurrency?: WorkflowConcurrencyPort;
}

export interface LinearWorkflowHarness {
  activities: WorkflowActivities;
  execute(run: WorkflowRunRecord): Promise<WorkflowRunRecord>;
  resume(run: WorkflowRunRecord): Promise<WorkflowRunRecord>;
}

export function createLinearWorkflowHarness(options: LinearWorkflowOptions): LinearWorkflowHarness {
  const activities = createWorkflowActivities({
    store: options.store,
    gateway: options.gateway as any,
    hitl: options.hitl,
    concurrency: options.concurrency ?? new InMemoryWorkflowConcurrencyPort(),
    runtime: options.runtime,
    executionContextForRun: options.executionContextForRun,
    activityContext: { cancellationSignal: new AbortController().signal, heartbeat: () => undefined },
  });

  const advance = async (run: WorkflowRunRecord, resuming: boolean): Promise<WorkflowRunRecord> => {
    const args = { tenantId: run.tenantId, runId: run.id, concurrencyToken: run.concurrencyToken };
    if (!resuming) await activities.begin(args);
    const loaded = await activities.load(args);
    const ordered = topologicalOrder(loaded.definition.nodes, loaded.definition.edges);
    if (!ordered || loaded.definition.edges.some((edge) => edge.branch !== undefined)) {
      throw new Error('线性测试辅助器不支持分支或非法拓扑');
    }
    let resumingNode = resuming;
    try {
      for (const node of ordered) {
        const step = loaded.steps.find((item) => item.nodeId === node.id);
        if (!step || step.status === 'succeeded' || step.status === 'skipped') continue;
        const nodeResuming = resumingNode && step.status === 'waiting_approval';
        let outcome = await activities.execute({
          ...args,
          nodeId: node.id,
          resuming: nodeResuming,
        });
        let retries = 0;
        while (outcome.kind === 'failed' && outcome.retryable && !outcome.step.sideEffectUnknown && retries < 2) {
          retries += 1;
          outcome = await activities.execute({
            ...args,
            nodeId: node.id,
            retry: true,
            resuming: nodeResuming,
          });
        }
        if (outcome.kind === 'waiting_approval') {
          return (await options.store.getWorkflowRun(run.tenantId, run.id))!;
        }
        if (outcome.kind === 'failed') {
          await activities.failStep({ ...args, nodeId: node.id, code: outcome.code, message: outcome.message });
          await activities.finish({ ...args, target: 'failed', code: outcome.code, message: outcome.message });
          return (await options.store.getWorkflowRun(run.tenantId, run.id))!;
        }
        if (nodeResuming) resumingNode = false;
      }
      await activities.finish({ ...args, target: 'succeeded' });
      return (await options.store.getWorkflowRun(run.tenantId, run.id))!;
    } catch (error) {
      const code = error instanceof WorkflowRuntimeError ? error.code : 'runtime_error';
      const message = error instanceof Error ? error.message : String(error);
      await activities.finish({ ...args, target: 'failed', code, message });
      return (await options.store.getWorkflowRun(run.tenantId, run.id))!;
    }
  };

  return {
    activities,
    execute: (run) => advance(run, false),
    resume: (run) => advance(run, true),
  };
}

export function createTemporalClientStub() {
  return {
    workflow: {
      start: async () => ({}),
      getHandle: () => ({
        cancel: async () => undefined,
        signal: async () => undefined,
        result: async () => undefined,
      }),
    },
    schedule: {
      getHandle: () => ({ delete: async () => undefined }),
      create: async () => ({}),
    },
  } as any;
}

export function createLinearTemporalClient(store: MetadataStore, harness: LinearWorkflowHarness) {
  const active = new Map<string, Promise<WorkflowRunRecord>>();
  return {
    workflow: {
      start: async (_type: string, input: { args?: [{ runId?: string; tenantId?: string }] }) => {
        const args = input.args?.[0];
        if (!args?.runId || !args.tenantId) return {};
        const run = await store.getWorkflowRun(args.tenantId, args.runId);
        if (run && !active.has(args.runId)) {
          active.set(args.runId, harness.execute(run));
        }
        return {};
      },
      getHandle: (workflowId: string) => {
        const runId = workflowId.replace(/^eap-run-/, '');
        return {
          cancel: async () => undefined,
          signal: async () => undefined,
          result: async () => active.get(runId),
        };
      },
    },
  } as any;
}
