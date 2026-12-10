/**
 * 知识文档的可见性判定 —— **全平台唯一口径**。
 *
 * ## 为什么下沉到这里
 *
 * 这条规则原来只写在 `packages/mcp-hub/src/servers/knowledge.ts` 里（检索时过滤）。
 * 但证据链的输出层（`packages/agent-core`）还要再判一次
 * 「这份文档现在还对这个调用方可见吗」——
 * 两份口径必然漂移：一份放宽一份收紧，
 * 结果就是「检索时看不见、引用时看得见」这种说不清的边界，
 * 而且**没人能说清到底哪一份说了算**。
 *
 * 所以把规则下沉到 platform-core（底座），检索侧与引用侧共用同一份实现。
 *
 * ## 三道门
 *
 * 1. **租户一致** —— 跨租户一律不可见；
 * 2. **密级不高于调用方** —— 调用方 clearance ≥ 文档密级；
 * 3. **部门匹配** —— 文档归属 `all`（全员可见）或落在调用者的部门集合里。
 *
 * 少一道门就是一条越权面，所以这三道门**都在这里**，调用方不允许自己少判。
 */
import type { SensitivityLevel } from './types.js';

/**
 * 密级 → 数值（从低到高）。
 *
 * `public < internal < confidential`。
 */
export const CLEARANCE: Record<SensitivityLevel, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
};

/** 调用方的可见性上下文。 */
export interface KnowledgeViewer {
  tenantId: string;
  /** 调用者的部门集合（多部门用户取并集）。 */
  deptIds: string[];
  /** 调用者的数据密级 —— 决定能看到多高的密级。 */
  sensitivity: SensitivityLevel;
  /** 身份属性未确认时，只能读取全员可见的非涉密文档。 */
  restricted?: boolean;
  /**
   * 额外允许的部门。
   *
   * 用途：检索时可以显式带 `deptScope`（只能带自己有权访问的部门，
   * 管理员例外）—— 证据链在引用侧重新校验时必须把当时的部门范围算进去，
   * 否则「用 deptScope 检索到的文档」会被自己的校验判成不可见（误报）。
   */
  extraDeptIds?: string[];
}

/** 被判定对象的最小形状。 */
export interface KnowledgeDocVisibility {
  tenantId: string;
  deptId: string;
  sensitivity: SensitivityLevel;
}

/** 密级 → clearance。未知档位按 `public` 处理（取最保守的一侧）。 */
export function sensitivityClearance(level: SensitivityLevel): number {
  return CLEARANCE[level] ?? CLEARANCE.public;
}

/**
 * 调用方能否看到这份文档。
 *
 * 与 `packages/mcp-hub/src/servers/knowledge.ts` 的检索过滤**必须同口径** ——
 * 检索时能看到的，引用时也要能判定为可见；反之亦然。
 */
export function canViewKnowledgeDoc(
  viewer: KnowledgeViewer,
  doc: KnowledgeDocVisibility,
): boolean {
  // 1) 租户
  if (doc.tenantId !== viewer.tenantId) return false;
  // 身份属性未确认时，不信任其部门声明；全员可见的非涉密资源仍可读。
  if (viewer.restricted) {
    return doc.deptId === 'all' && sensitivityClearance(doc.sensitivity) < sensitivityClearance('confidential');
  }
  // 2) 密级
  if (sensitivityClearance(doc.sensitivity) > sensitivityClearance(viewer.sensitivity)) return false;
  // 3) 部门：`all` 全员可见；否则要落在调用方的部门范围里。
  if (doc.deptId === 'all') return true;
  const allowed = [...viewer.deptIds, ...(viewer.extraDeptIds ?? [])];
  return allowed.some((deptId) => !!deptId && deptId === doc.deptId);
}
