import { describe, expect, it } from 'vitest';
import {
  approvalStatusLabel,
  auditStatusLabel,
  focusChunkIndex,
  knowledgeApprovalSummary,
  localDateTimeToIso,
  parsedPageLabel,
  parsedSourceType,
  sensitivityTone,
  stripUploadExtension,
  uploadKindOf,
} from '../apps/webui/src/format';
import { buildFollowUpPrompts, collectChatArtifacts, collectChatText, splitCitationText } from '../apps/webui/src/citation';
import { splitSearchHighlight } from '../apps/webui/src/format';

/**
 * 共享展示格式的门禁 —— 密级色调与时间解析都收口在 `apps/webui/src/format.ts`，
 * 这里断言它们**不会悄悄退化**。
 */
describe('密级徽标色调', () => {
  it('严重度单调：越敏感越显眼，不出现「内部比机密还抢眼」', () => {
    expect(sensitivityTone('public')).toBe('neutral');
    expect(sensitivityTone('internal')).toBe('primary');
    expect(sensitivityTone('confidential')).toBe('error');
  });

  it('未知密级按 internal 处理，不落到 neutral（避免密级被视觉降级）', () => {
    expect(sensitivityTone('unknown-level')).toBe('primary');
    expect(sensitivityTone('')).toBe('primary');
  });
});

describe('审批状态中文展示', () => {
  it('与审批中心筛选按钮一致：pending/approved/executed/rejected/cancelled/expired', () => {
    expect(approvalStatusLabel('pending')).toBe('待审批');
    expect(approvalStatusLabel('approved')).toBe('已批准');
    expect(approvalStatusLabel('executed')).toBe('已执行');
    expect(approvalStatusLabel('rejected')).toBe('已驳回');
    expect(approvalStatusLabel('cancelled')).toBe('已取消');
    expect(approvalStatusLabel('expired')).toBe('已过期');
    expect(approvalStatusLabel('custom')).toBe('custom');
    expect(auditStatusLabel('ok')).toBe('成功');
    expect(auditStatusLabel('error')).toBe('失败');
    expect(auditStatusLabel('blocked')).toBe('已拦截');
    expect(auditStatusLabel('unknown')).toBe('unknown');
  });
});

describe('知识库来源与上传格式纯函数', () => {
  it('来源识别 / 页码文案 / 上传类型与标题去后缀', () => {
    expect(parsedSourceType('docx')).toBe('docx');
    expect(parsedSourceType('text')).toBeNull();
    expect(parsedPageLabel('xlsx', 2)).toBe('第 2 个工作表');
    expect(parsedPageLabel('pptx', 3)).toBe('第 3 张幻灯片');
    expect(parsedPageLabel(null, 1)).toBe('第 1 页');
    expect(uploadKindOf('制度.DOCX')).toBe('docx');
    expect(uploadKindOf('旧制度.doc')).toBe('legacy');
    expect(uploadKindOf('图片.png')).toBe('unsupported');
    expect(stripUploadExtension('2026制度.xlsx')).toBe('2026制度');
    expect(stripUploadExtension('无扩展名')).toBe('无扩展名');
  });
});

describe('知识库引用定位', () => {
  it('优先按 chunkId 命中，其次按页码找第一个子块，无目标返回 -1', () => {
    const chunks = [
      { id: 'c1', pageNo: 1 },
      { id: 'c2', pageNo: 2 },
      { id: 'c3', pageNo: 2 },
    ];
    expect(focusChunkIndex(chunks, { chunkId: 'c3', pageNo: 1 })).toBe(2);
    expect(focusChunkIndex(chunks, { chunkId: 'missing', pageNo: 2 })).toBe(1);
    expect(focusChunkIndex(chunks, { pageNo: 9 })).toBe(-1);
    expect(focusChunkIndex(undefined, { pageNo: 1 })).toBe(-1);
    expect(focusChunkIndex(chunks, null)).toBe(-1);
  });
});

describe('知识库审批语义摘要', () => {
  it('解析型 Office 入库展示来源/页口径/分块/版本/生效日期，非知识库工具返回 null', () => {
    const summary = knowledgeApprovalSummary('knowledge.upsert_pdf_document', {
      title: '费用报销制度',
      sourceType: 'xlsx',
      sourceName: '费用制度.xlsx',
      deptId: 'dept-finance',
      sensitivity: 'internal',
      pageCount: 2,
      chunkCount: 7,
      docVersion: 'v3.0',
      effectiveDate: '2026-08-01',
      parseQuality: 'low',
    });
    expect(summary?.title).toBe('知识库文档入库（Excel）');
    expect(summary?.fields).toContain('来源：Excel');
    expect(summary?.fields).toContain('工作表数：2');
    expect(summary?.fields).toContain('分块数：7');
    expect(summary?.fields).toContain('版本：v3.0');
    expect(summary?.fields).toContain('生效日期：2026-08-01');
    expect(summary?.fields).toContain('解析质量：一般（建议核对正文）');
    expect(knowledgeApprovalSummary('knowledge.delete_document', { id: 'doc-1', title: '旧制度' }))
      .toEqual({ title: '知识库文档删除', fields: ['标题：旧制度', '文档 ID：doc-1'] });
    expect(knowledgeApprovalSummary('shell.exec', { cmd: 'ls' })).toBeNull();
  });
});

describe('本地时间文本解析', () => {
  it('按本地时区解析 YYYY-MM-DD HH:mm 并转成 ISO', () => {
    const iso = localDateTimeToIso('2026-12-12 09:30');
    expect(iso).toBeDefined();
    const parsed = new Date(iso as string);
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(11);
    expect(parsed.getDate()).toBe(12);
    expect(parsed.getHours()).toBe(9);
    expect(parsed.getMinutes()).toBe(30);
  });

  it('T 分隔与带秒的写法同样接受', () => {
    expect(localDateTimeToIso('2026-12-12T09:30')).toBe(localDateTimeToIso('2026-12-12 09:30'));
    expect(localDateTimeToIso('2026-12-12 09:30:45')).toBeDefined();
    expect(localDateTimeToIso('  2026-12-12 09:30  ')).toBe(localDateTimeToIso('2026-12-12 09:30'));
  });

  it('非法输入返回 undefined，调用方据此提示「条件未生效」', () => {
    expect(localDateTimeToIso('')).toBeUndefined();
    expect(localDateTimeToIso('   ')).toBeUndefined();
    expect(localDateTimeToIso('不是时间')).toBeUndefined();
    expect(localDateTimeToIso('2026-13-45 09:30')).toBeUndefined();
    expect(localDateTimeToIso('2026-12-12 25:00')).toBeUndefined();
    // 只给日期不算合法输入：按规范会被当成 UTC 零点，与其余本地时间输入不同源
    expect(localDateTimeToIso('2026-12-12')).toBeUndefined();
  });
});

describe('对话回答引用解析', () => {
  it('识别 [文件名, p.N] 引用并保留普通文本，非法页码/超长标题按普通文本', () => {
    const segments = splitCitationText('依据[差旅制度, p.2]与[员工手册, p.12]，详见[x, p.0]。');
    expect(segments.filter((item) => item.kind === 'citation').map((item) => [item.title, item.pageNo])).toEqual([
      ['差旅制度', 2],
      ['员工手册', 12],
    ]);
    expect(segments.map((item) => item.text).join('')).toBe('依据[差旅制度, p.2]与[员工手册, p.12]，详见[x, p.0]。');
    expect(splitCitationText('无引用文本')).toEqual([{ kind: 'text', text: '无引用文本' }]);
  });
});

describe('检索命中关键词高亮', () => {
  it('按空白拆词并忽略大小写，保留原文大小写', () => {
    const segments = splitSearchHighlight('Annual Leave 年假 approval 流程', 'leave approval');
    expect(segments.filter((s) => s.match).map((s) => s.text)).toEqual(['Leave', 'approval']);
    expect(segments.map((s) => s.text).join('')).toBe('Annual Leave 年假 approval 流程');
    expect(splitSearchHighlight('无匹配', '不存在')).toEqual([{ text: '无匹配', match: false }]);
  });
});

describe('聊天产物抽屉数据收集', () => {
  it('从嵌套消息中收集去重引用与附件名', () => {
    const result = collectChatArtifacts({
      messages: [
        { content: [{ type: 'text', text: '依据[制度A, p.2]与[制度A, p.2]，另见[手册, p.5]' }] },
        { content: [{ type: 'file', filename: '报告.docx' }, { type: 'image', filename: '截图.png' }] },
      ],
    });
    expect(result.citations).toEqual([
      { title: '制度A', pageNo: 2 },
      { title: '手册', pageNo: 5 },
    ]);
    expect(result.files).toEqual(['报告.docx', '截图.png']);
    expect(result.links).toEqual([]);
    expect(collectChatArtifacts('访问 https://example.com/a?b=1 了解详情').links).toEqual(['https://example.com/a?b=1']);
  });
});

describe('规则化 FollowUp 建议', () => {
  it('根据回答文本命中步骤/数字/引用生成对应建议并补足 3 条', () => {
    const prompts = buildFollowUpPrompts('步骤：\n1. 提交申请\n2. 部门审批，超过 5000 元需要财务复核，依据[差旅制度, p.2]。');
    expect(prompts.map((p) => p.label)).toContain('整理成待办清单');
    expect(prompts.map((p) => p.label)).toContain('生成对比表');
    expect(prompts.map((p) => p.label)).toContain('展开制度依据');
    expect(prompts).toHaveLength(3);
    expect(buildFollowUpPrompts('好的。').length).toBeLessThanOrEqual(3);
    expect(collectChatText({ a: ['x', { b: 'y' }] })).toContain('x');
  });
});

describe('外部身份接入固定三家预设', () => {
  it('固定为钉钉 / 飞书 / 企业微信三家，alias 与仓库 Keycloak 模板一一对应', async () => {
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { EXTERNAL_IDP_PRESETS } = await import('../apps/webui/src/external-idps.js');
    expect(EXTERNAL_IDP_PRESETS.map((preset) => [preset.alias, preset.label])).toEqual([
      ['dingtalk', '钉钉'],
      ['feishu', '飞书'],
      ['wecom', '企业微信'],
    ]);
    expect(EXTERNAL_IDP_PRESETS).toHaveLength(3);
    for (const preset of EXTERNAL_IDP_PRESETS) {
      expect(preset.template, preset.alias).toBe(`deploy/compose/keycloak/idp-templates/${preset.alias}.json`);
      expect(existsSync(resolve(process.cwd(), preset.template)), preset.template).toBe(true);
    }
  });

  it('切换接入只保存三家预设、保留其余已接入项并忽略未识别来源；取消接入可移除', async () => {
    const { toggleExternalIdpPreset } = await import('../apps/webui/src/external-idps.js');
    const settings = {
      effective: [
        { alias: 'feishu', label: '飞书' },
        { alias: 'legacy-idp', label: '旧来源' },
      ],
      managed: null,
      env: [{ alias: 'feishu', label: '飞书' }],
      source: 'env' as const,
    };
    expect(toggleExternalIdpPreset(settings, 'dingtalk', true)).toEqual([
      { alias: 'dingtalk', label: '钉钉' },
      { alias: 'feishu', label: '飞书' },
    ]);
    expect(toggleExternalIdpPreset(settings, 'wecom', true)).toEqual([
      { alias: 'feishu', label: '飞书' },
      { alias: 'wecom', label: '企业微信' },
    ]);
    expect(toggleExternalIdpPreset(settings, 'feishu', false)).toEqual([]);
    expect(toggleExternalIdpPreset(null, 'wecom', true)).toEqual([{ alias: 'wecom', label: '企业微信' }]);
  });
});
