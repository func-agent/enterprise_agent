/**
 * 节点目录 —— 每种节点类型的展示元数据与默认配置。
 *
 * 单一事实来源：画布节点标签、左侧节点栏、表单默认值都从这里取，
 * 避免三处各写一份导致「画布上叫 A、表单里叫 B」。
 *
 * Agent 节点自阶段 D 起提供入口：服务端已有 `agent:1` 处理器。
 * 此前刻意不放入口 —— 前端放出但后端跑不通，比不放更糟。
 */
import type { BranchKind, WorkflowNode, WorkflowNodeType } from './types';
import { NODE_BRANCH_VALUES, SUPPORTED_NODE_IMPLEMENTATIONS, SUPPORTED_SCHEMA_VERSIONS } from '@eap/workflow-core/types';
import { SUPPORTED_OPERATORS, UNARY_OPERATORS } from '@eap/workflow-core/condition';

/**
 * 新建节点时的上下文。
 *
 * 默认配置里的引用必须指向**真实存在的输入字段**：
 * 写死 `input.question` 之类的名字，界面里根本没这个字段，
 * 服务端会以 `unknown_ref_field` 拒掉整份定义，用户还没开始配就存不下去。
 */
export interface NodeDefaultContext {
  /** 当前定义里已声明的输入字段名（开始节点 inputSchema.properties 的键）。 */
  inputFields: readonly string[];
}

export interface NodeTypeDef {
  type: WorkflowNodeType;
  label: string;
  description: string;
  /**
   * 画布节点强调色（对应 styles.css 的 --node-* 令牌名）。
   *
   * 这里存的是**令牌名**而不是 Tailwind 色阶片段：
   * 节点配色要跟着平台配色体系走，不能在组件里写死 border-emerald-400。
   */
  tone: string;
  /** 新建节点时的默认配置。 */
  defaultConfig: (context: NodeDefaultContext) => Record<string, unknown>;
  /** 新建节点的默认显示名。 */
  defaultName: string;
}

export interface NodeTypeMeta extends NodeTypeDef {
  /**
   * 分支出口；未列出的节点类型只有一个出口。
   *
   * 不在目录里逐个手写，一律取服务端 `NODE_BRANCH_VALUES` ——
   * 手写时服务端改分支取值（哪怕只是换个名字）前端不会跟着变，
   * 画布上能连出服务端拒绝执行的边。
   */
  branches: readonly BranchKind[];
}

/**
 * 条件节点支持的算子 —— 直接取服务端 `SUPPORTED_OPERATORS`。
 *
 * 以前这里是手抄的 12 个字面量，注释写着「与服务端一致」；
 * 服务端加一个算子后前端的算子下拉框不会跟着出现，用户就没法选。
 */
export const CONDITION_OPERATORS = SUPPORTED_OPERATORS;

/**
 * 一元算子不接受右操作数 —— 同上，取服务端 `UNARY_OPERATORS`。
 *
 * 显式放宽成 `ReadonlySet<string>`：表单里的算子值来自用户输入与草稿 JSON，
 * 拿到的是 `string` 而不是收窄后的 `ConditionOperator`。在这里收窄会把
 * 「运行时校验」变成「编译期断言」，让每个调用点都得写 as 断言。
 */
export const UNARY_CONDITION_OPERATORS: ReadonlySet<string> = UNARY_OPERATORS;

const NODE_TYPE_DEFS: readonly NodeTypeDef[] = [
  {
    type: 'input',
    label: '开始',
    description: '定义流程的输入表单字段',
    tone: 'input',
    defaultName: '开始',
    defaultConfig: () => ({ fields: [] }),
  },
  {
    type: 'llm',
    label: '模型',
    description: '调用平台虚拟模型生成内容',
    tone: 'llm',
    defaultName: '模型',
    defaultConfig: (context) => ({
      model: 'smart-model',
      systemPrompt: '你是一个严谨的业务助手',
      // 引用第一个真实存在的输入字段；没有输入字段时退回占位文本（合法但要用户改）。
      userPrompt: context.inputFields.length > 0
        ? [{ $ref: `input.${context.inputFields[0]}` }]
        : '（请填写用户提示词）',
      maxOutputTokens: 512,
    }),
  },
  {
    type: 'knowledge',
    label: '知识检索',
    description: '在企业知识库中检索并按权限过滤',
    tone: 'knowledge',
    defaultName: '知识检索',
    defaultConfig: (context) => ({
      query: context.inputFields.length > 0
        ? { $ref: `input.${context.inputFields[0]}` }
        : '（请填写检索问题）',
      topK: 5,
    }),
  },
  {
    type: 'tool',
    label: '工具',
    description: '经网关调用受治理的 MCP 工具',
    tone: 'tool',
    defaultName: '工具',
    defaultConfig: () => ({ serverId: '', tool: '', args: {} }),
  },
  {
    type: 'condition',
    label: '条件',
    description: '按表达式分流到真 / 假两条分支',
    tone: 'condition',
    defaultName: '条件',
    defaultConfig: (context) => ({
      condition: {
        left: context.inputFields.length > 0 ? { $ref: `input.${context.inputFields[0]}` } : '',
        operator: 'contains',
        right: '',
      },
    }),
  },
  {
    type: 'agent',
    label: 'Agent',
    description: '自主循环：按指令调用工具并给出结论',
    tone: 'agent',
    defaultName: 'Agent',
    defaultConfig: (context) => ({
      model: 'smart-model',
      // 指令是纯文本：上游产物会作为材料整体交给 Agent，不需要在指令里再引用一次。
      instruction: context.inputFields.length > 0
        ? '请依据给出的材料完成任务并给出结论'
        : '（请填写 Agent 指令）',
      maxIterations: 5,
      // 允许集合默认为空：自主循环能调哪些工具必须由作者显式点名。
      allowedTools: [],
    }),
  },
  {
    type: 'approval',
    label: '人工审核',
    description: '挂起等待人工批准或驳回',
    tone: 'approval',
    defaultName: '人工审核',
    defaultConfig: () => ({ title: '人工审核', description: '请确认后继续', summary: '' }),
  },
  {
    type: 'transform',
    label: '数据转换',
    description: '映射、合并或提取上游数据',
    tone: 'transform',
    defaultName: '数据转换',
    defaultConfig: () => ({ operation: 'map', fields: {} }),
  },
  {
    type: 'http',
    label: 'HTTP 请求',
    description: '调用白名单内的企业 HTTPS 接口',
    tone: 'http',
    defaultName: 'HTTP 请求',
    defaultConfig: () => ({ method: 'GET', url: 'https://', headers: {} }),
  },
  {
    type: 'loop',
    label: '循环批处理',
    description: '对数组逐项执行内嵌子流程',
    tone: 'loop',
    defaultName: '循环批处理',
    defaultConfig: () => ({ items: [], maxIterations: 20, concurrency: 1, body: null }),
  },
  {
    type: 'subflow',
    label: '子流程',
    description: '按固定发布版本调用另一个工作流',
    tone: 'subflow',
    defaultName: '子流程',
    defaultConfig: () => ({ workflowId: '', version: 1, input: {} }),
  },
  {
    type: 'output',
    label: '输出',
    description: '把上游结果整理成流程输出',
    tone: 'output',
    defaultName: '输出',
    defaultConfig: () => ({ fields: {} }),
  },
];

/** 目录项 + 服务端分支取值 = 画布实际使用的元数据。 */
export const NODE_TYPES: readonly NodeTypeMeta[] = NODE_TYPE_DEFS.map((def) => ({
  ...def,
  branches: NODE_BRANCH_VALUES[def.type] ?? [],
}));

const META_BY_TYPE = new Map(NODE_TYPES.map((item) => [item.type, item]));

export function nodeMeta(type: WorkflowNodeType): NodeTypeMeta {
  const meta = META_BY_TYPE.get(type);
  if (!meta) {
    // 未知类型（脏数据或未来新增）也要能画出来，不能白屏。
    // branches 仍取服务端表：服务端新增类型后前端即使还没加目录项，
    // 分支判定也不会与执行侧脱节。
    return {
      type,
      label: type,
      description: '未知节点类型',
      tone: 'output',
      defaultName: type,
      defaultConfig: () => ({}),
      branches: NODE_BRANCH_VALUES[type] ?? [],
    };
  }
  return meta;
}

/** 节点是否允许携带分支出口。 */
export function allowsBranch(type: WorkflowNodeType, branch: BranchKind | undefined): boolean {
  if (!branch) return true;
  return nodeMeta(type).branches.includes(branch);
}

/**
 * 新建定义用的结构版本 —— 取服务端 `SUPPORTED_SCHEMA_VERSIONS` 的最新一档。
 *
 * 与 `latestImplVersion` 同理：顶层 schemaVersion 管定义结构，implVersion 管单个
 * 节点的执行语义，两者独立演进（见设计文档 R4）。
 */
export function latestSchemaVersion(): number {
  const versions = SUPPORTED_SCHEMA_VERSIONS;
  return versions[versions.length - 1];
}

/**
 * 新建节点用的实现版本 —— 取服务端支持列表里的**最新**一档。
 *
 * 以前写死 `implVersion: 1`：服务端把某个节点类型的执行语义升到 implVersion 2
 * （语义不兼容的改动必须升版本，见设计文档 R4）后，前端仍按 1 建节点，
 * 新建的节点会静默落在旧语义上。查不到（脏数据里的未知类型）时回落 1，
 * 与服务端「缺省视为 1」一致。
 */
export function latestImplVersion(type: WorkflowNodeType): number {
  const versions = SUPPORTED_NODE_IMPLEMENTATIONS[type];
  if (!versions || versions.length === 0) return 1;
  return versions[versions.length - 1];
}

/** 新建一个节点（带唯一 id 与默认位置）。 */
export function createNode(
  type: WorkflowNodeType,
  id: string,
  position: { x: number; y: number },
  context: NodeDefaultContext = { inputFields: [] },
): WorkflowNode {
  const meta = nodeMeta(type);
  const node: WorkflowNode = {
    id,
    type,
    implVersion: latestImplVersion(type),
    name: meta.defaultName,
    position,
    config: meta.defaultConfig(context),
  };
  return node;
}

/** 节点配置读取（永远返回对象，避免到处写 ?.）。 */
export function nodeConfig(node: WorkflowNode): Record<string, unknown> {
  return (node.config ?? {}) as Record<string, unknown>;
}

/** 读取节点配置里的字符串字段。 */
export function configString(node: WorkflowNode, key: string, fallback = ''): string {
  const value = nodeConfig(node)[key];
  return typeof value === 'string' ? value : fallback;
}

/** 读取节点配置里的数字字段。 */
export function configNumber(node: WorkflowNode, key: string, fallback?: number): number | undefined {
  const value = nodeConfig(node)[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fallback;
}

/** 读取节点配置里的对象字段。 */
export function configObject(node: WorkflowNode, key: string): Record<string, unknown> {
  const value = nodeConfig(node)[key];
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

/** 读取节点配置里的数组字段。 */
export function configArray(node: WorkflowNode, key: string): unknown[] {
  const value = nodeConfig(node)[key];
  return Array.isArray(value) ? value : [];
}
