/**
 * 工作流模板 —— 资源槽位的抽取与绑定（见设计文档 12.1、12.2、12.3）。
 *
 * 模板只包含流程结构和**资源槽位**，不包含租户物理资源：
 * 模型、知识范围、逻辑工具在模板里一律变成 `{"$slot": "<槽位名>"}` 占位符，
 * 安装时由调用者绑定成自己有权使用的真实资源。
 *
 * 为什么要「抽走」而不是「带着走」：平台模板是 V1 唯一的跨租户载体，
 * 知识库 ID、工具名一旦跨租户复用，就等于开了一条越权通道（见 12 章开头）。
 * 所以模板里**连资源名都不留**，槽位只有类别和序号。
 */
import {
  isTemplateSlot,
  TEMPLATE_SLOT_KEY,
  validateDefinition,
  type WorkflowDefinition,
  type WorkflowResourceScope,
} from '@eap/workflow-core';
import { assertUsableValidation, WorkflowHttpError } from './http.js';

/** 槽位类别 —— 与资源白名单的分类一一对应。 */
export type WorkflowTemplateSlotKind = 'model' | 'knowledge' | 'tool';

/** 一个资源槽位。 */
export interface WorkflowTemplateSlot {
  /** 槽位名，模板定义里以 `{"$slot": "<name>"}` 引用。 */
  name: string;
  kind: WorkflowTemplateSlotKind;
  /** 展示名 —— 不含任何租户资源信息。 */
  label: string;
  /** 引用该槽位的节点。 */
  nodeIds: string[];
}

/** 一次绑定 —— 把某个槽位指向调用者有权使用的真实资源。 */
export interface WorkflowTemplateBinding {
  slot: string;
  /** 模型名 / 知识范围标识 / `serverId/tool`。 */
  value: string;
}

/** 槽位类别的展示名。 */
const SLOT_LABEL: Record<WorkflowTemplateSlotKind, string> = {
  model: '对话模型',
  knowledge: '知识范围',
  tool: '逻辑工具',
};

/** 工具标识格式 `serverId/tool` —— 与校验层同一口径。 */
const TOOL_REF_PATTERN = /^[A-Za-z0-9._:-]+\/[A-Za-z0-9._:-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 取槽位名；不是占位符时返回 undefined。 */
function slotNameOf(value: unknown): string | undefined {
  return isTemplateSlot(value) ? value[TEMPLATE_SLOT_KEY] : undefined;
}

/**
 * 从工作流定义里抽取资源槽位，得到「模板定义」。
 *
 * 抽取覆盖节点契约里**全部**资源字段：LLM / Agent 的 `model`、
 * 知识节点的 `knowledgeScope`、工具节点的 `serverId` + `tool`、
 * Agent 节点的 `allowedTools`。少抽一个就等于把租户资源泄漏出去，
 * 所以 `assertTemplateHasNoPhysicalResource` 会在安装前再兜一次底。
 *
 * 同一资源被多个节点引用时合并为同一个槽位 —— 绑定一次即可，不必逐节点重选。
 */
export function extractTemplateDefinition(definition: WorkflowDefinition): {
  definition: WorkflowDefinition;
  slots: WorkflowTemplateSlot[];
} {
  // 深拷贝：绝不能改到调用方传进来的对象（那还是线上工作流的定义）。
  const clone = JSON.parse(JSON.stringify(definition)) as WorkflowDefinition;
  const slots: WorkflowTemplateSlot[] = [];
  const counters: Record<WorkflowTemplateSlotKind, number> = { model: 0, knowledge: 0, tool: 0 };
  const byResource = new Map<string, WorkflowTemplateSlot>();

  const slotFor = (kind: WorkflowTemplateSlotKind, resource: string, nodeId: string): WorkflowTemplateSlot => {
    const key = `${kind}:${resource}`;
    const existing = byResource.get(key);
    if (existing) {
      if (!existing.nodeIds.includes(nodeId)) existing.nodeIds.push(nodeId);
      return existing;
    }
    counters[kind] += 1;
    const created: WorkflowTemplateSlot = {
      name: `${kind}-${counters[kind]}`,
      kind,
      label: SLOT_LABEL[kind],
      nodeIds: [nodeId],
    };
    slots.push(created);
    byResource.set(key, created);
    return created;
  };

  for (const node of clone.nodes ?? []) {
    const config = node.config;
    if (!isPlainObject(config)) continue;

    if (node.type === 'llm' || node.type === 'agent') {
      const model = config.model;
      if (typeof model === 'string' && model.trim()) {
        config.model = { [TEMPLATE_SLOT_KEY]: slotFor('model', model, node.id).name };
      }
    }

    if (node.type === 'knowledge') {
      const scope = config.knowledgeScope;
      if (typeof scope === 'string' && scope.trim()) {
        config.knowledgeScope = { [TEMPLATE_SLOT_KEY]: slotFor('knowledge', scope, node.id).name };
      }
    }

    if (node.type === 'tool') {
      const serverId = config.serverId;
      const tool = config.tool;
      if (typeof serverId === 'string' && serverId.trim() && typeof tool === 'string' && tool.trim()) {
        const slot = slotFor('tool', `${serverId}/${tool}`, node.id);
        // 两个字段指向同一个槽位：绑定时按 `serverId/tool` 整串拆回去。
        config.serverId = { [TEMPLATE_SLOT_KEY]: slot.name };
        config.tool = { [TEMPLATE_SLOT_KEY]: slot.name };
      }
    }

    if (node.type === 'agent' && Array.isArray(config.allowedTools)) {
      config.allowedTools = config.allowedTools.map((entry) => {
        if (typeof entry !== 'string' || !entry.trim()) return entry;
        // 已经是占位符的保持原样：源工作流本身可能来自另一个模板。
        if (isTemplateSlot(entry)) return entry;
        return { [TEMPLATE_SLOT_KEY]: slotFor('tool', entry, node.id).name };
      });
    }
  }

  return { definition: clone, slots };
}

/**
 * 模板定义里不允许残留租户物理资源。
 *
 * 模板是跨租户载体（见 12 章开头）：只要有一个字段漏抽，
 * 平台模板就会把某个租户的资源名带给所有安装者。
 * 这是安装前的最后一道闸 —— 宁可安装失败，也不能带着别人的资源名发布出去。
 */
export function assertTemplateHasNoPhysicalResource(definition: WorkflowDefinition): void {
  const fields: readonly [string, string][] = [
    ['model', 'model'],
    ['knowledgeScope', 'knowledgeScope'],
    ['serverId', 'serverId'],
    ['tool', 'tool'],
  ];
  for (const node of definition.nodes ?? []) {
    const config = node.config;
    if (!isPlainObject(config)) continue;
    for (const [key, field] of fields) {
      const value = config[key];
      if (value === undefined || value === null) continue;
      if (isTemplateSlot(value)) continue;
      if (typeof value === 'string' && !value.trim()) continue;
      throw new WorkflowHttpError(
        400,
        'template_definition_invalid',
        `模板定义里残留了租户物理资源：节点 ${node.id} 的 ${field}`,
      );
    }
    const allowed = config.allowedTools;
    if (Array.isArray(allowed)) {
      for (const entry of allowed) {
        if (entry === undefined || entry === null) continue;
        if (isTemplateSlot(entry)) continue;
        throw new WorkflowHttpError(
          400,
          'template_definition_invalid',
          `模板定义里残留了租户物理资源：节点 ${node.id} 的 allowedTools`,
        );
      }
    }
  }
}

/**
 * 把模板定义按绑定还原成调用者自己的工作流定义。
 *
 * - 槽位必须**全部**绑定：缺一个就报错，并把未绑定的槽位名一并返回，
 *   调用方据此提示用户去选，而不是给出一份跑不起来的定义（见 12.2 第 3 点）；
 * - 绑定值必须是调用者有权使用的资源 —— 还原后立刻按调用者身份重校验，
 *   权限与 Schema 兼容性一起兜住；
 * - 工具槽位的绑定值是 `serverId/tool` 整串，落回节点时拆成两段。
 */
export function bindTemplateDefinition(
  templateDefinition: WorkflowDefinition,
  slots: WorkflowTemplateSlot[],
  bindings: WorkflowTemplateBinding[],
  resources: WorkflowResourceScope,
): WorkflowDefinition {
  const bound = new Map<string, string>();
  for (const binding of bindings) {
    if (!slots.some((slot) => slot.name === binding.slot)) {
      throw new WorkflowHttpError(
        400,
        'template_binding_unknown_slot',
        `未知的模板资源槽位：${binding.slot}`,
      );
    }
    const value = typeof binding.value === 'string' ? binding.value.trim() : '';
    if (!value) {
      throw new WorkflowHttpError(
        400,
        'template_binding_invalid',
        `资源槽位 ${binding.slot} 的绑定值不能为空`,
      );
    }
    bound.set(binding.slot, value);
  }
  const missing = slots.filter((slot) => !bound.has(slot.name));
  if (missing.length > 0) {
    throw new WorkflowHttpError(
      400,
      'template_bindings_incomplete',
      // 同时给标签和槽位名：两个「逻辑工具」光看标签分不出是哪一个，
      // 槽位名（tool-1 / tool-2）才是能定位的信息。
      `还有 ${missing.length} 个资源槽位未绑定：${missing.map((slot) => `${slot.label}(${slot.name})`).join('、')}`,
      { slots: missing.map((slot) => slot.name) },
    );
  }

  // 模板里若残留物理资源，安装必须失败 —— 不能把别人的资源名带进本租户。
  assertTemplateHasNoPhysicalResource(templateDefinition);

  const clone = JSON.parse(JSON.stringify(templateDefinition)) as WorkflowDefinition;
  for (const node of clone.nodes ?? []) {
    const config = node.config;
    if (!isPlainObject(config)) continue;

    const modelSlot = slotNameOf(config.model);
    if (modelSlot) config.model = bound.get(modelSlot);

    const knowledgeSlot = slotNameOf(config.knowledgeScope);
    if (knowledgeSlot) config.knowledgeScope = bound.get(knowledgeSlot);

    const serverSlot = slotNameOf(config.serverId);
    if (serverSlot) {
      const value = bound.get(serverSlot) ?? '';
      const slash = value.indexOf('/');
      if (slash <= 0 || slash === value.length - 1 || !TOOL_REF_PATTERN.test(value)) {
        throw new WorkflowHttpError(
          400,
          'template_binding_invalid',
          `工具槽位 ${serverSlot} 必须绑定成 serverId/tool 格式`,
        );
      }
      config.serverId = value.slice(0, slash);
    }
    const toolSlot = slotNameOf(config.tool);
    if (toolSlot) {
      const value = bound.get(toolSlot) ?? '';
      const slash = value.indexOf('/');
      if (slash <= 0 || slash === value.length - 1 || !TOOL_REF_PATTERN.test(value)) {
        throw new WorkflowHttpError(
          400,
          'template_binding_invalid',
          `工具槽位 ${toolSlot} 必须绑定成 serverId/tool 格式`,
        );
      }
      config.tool = value.slice(slash + 1);
    }

    if (node.type === 'agent' && Array.isArray(config.allowedTools)) {
      config.allowedTools = config.allowedTools.map((entry) => {
        const slot = slotNameOf(entry);
        if (!slot) return entry;
        const value = bound.get(slot) ?? '';
        if (!TOOL_REF_PATTERN.test(value)) {
          throw new WorkflowHttpError(
            400,
            'template_binding_invalid',
            `工具槽位 ${slot} 必须绑定成 serverId/tool 格式`,
          );
        }
        return value;
      });
    }
  }

  // 还原后按调用者身份重校验：权限与 Schema 兼容性一起兜住（见 12.2 第 3 点）。
  assertUsableValidation(validateDefinition(clone, { resources }));
  return clone;
}

/** 解析存储层读回来的资源槽位 —— 旧数据或脏数据一律当成没有槽位。 */
export function parseTemplateSlots(value: unknown): WorkflowTemplateSlot[] {
  if (!Array.isArray(value)) return [];
  const output: WorkflowTemplateSlot[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    if (typeof item.name !== 'string' || !item.name) continue;
    if (item.kind !== 'model' && item.kind !== 'knowledge' && item.kind !== 'tool') continue;
    output.push({
      name: item.name,
      kind: item.kind,
      label: typeof item.label === 'string' ? item.label : SLOT_LABEL[item.kind],
      nodeIds: Array.isArray(item.nodeIds)
        ? item.nodeIds.filter((id): id is string => typeof id === 'string')
        : [],
    });
  }
  return output;
}
