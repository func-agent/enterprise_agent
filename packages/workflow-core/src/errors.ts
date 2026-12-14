export type WorkflowSideEffect = 'none' | 'read' | 'write';

export interface WorkflowNodeErrorOptions {
  sideEffect: WorkflowSideEffect;
  retryable?: boolean;
  requestSent?: boolean;
  llmCalls?: number;
  toolCalls?: number;
  cause?: unknown;
}

export class WorkflowNodeError extends Error {
  readonly code: string;
  readonly sideEffect: WorkflowSideEffect;
  readonly retryable: boolean;
  readonly requestSent: boolean;
  readonly llmCalls?: number;
  readonly toolCalls?: number;

  constructor(code: string, message: string, options: WorkflowNodeErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'WorkflowNodeError';
    this.code = code;
    this.sideEffect = options.sideEffect;
    this.retryable = options.retryable === true;
    this.requestSent = options.requestSent === true;
    this.llmCalls = options.llmCalls;
    this.toolCalls = options.toolCalls;
  }
}
