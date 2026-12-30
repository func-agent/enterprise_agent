import { afterEach, describe, expect, it, vi } from 'vitest';
import { isOfficeLibraryItem, isPdfLibraryItem, isTextLibraryItem, officeLibraryKind } from '@eap/platform-core/types';
import { restoreLibraryItemVersionsBatch, updateLibraryItem, uploadLibraryFile } from '../apps/webui/src/api/library';
import { canAccessTab } from '../apps/webui/src/components/AppSidebar';
import { formatBytes } from '../apps/webui/src/format';
import { parseOfficeMarkdown } from '../apps/webui/src/library-format';
import {
  availableSensitivities,
  buildLibraryTree,
  buildTrashCleanupCsv,
  countTrashExpiringSoon,
  diffChars,
  diffLines,
  sideBySideDiff,
  latestHistoricalVersion,
  libraryAccessSummary,
  pairDiffRows,
  libraryDescendantIds,
  libraryItemPath,
  parseMemberBatch,
  selectableBatchRestoreIds,
  trashRemainingDays,
} from '../apps/webui/src/library';
import type { Identity, LibraryItemView } from '../apps/webui/src/types';

const IDENTITY: Identity = {
  tenant_id: 't-1',
  user_id: 'u-1',
  role: 'employee',
  dept_id: 'dept-general',
  sensitivity: 'internal',
};

function folder(id: string, name: string, parentId?: string): LibraryItemView {
  return {
    id,
    tenantId: 't-1',
    space: 'personal',
    spaceId: 'u-1',
    parentId,
    kind: 'folder',
    name,
    sizeBytes: 0,
    sensitivity: 'internal',
    ownerId: 'u-1',
    updatedBy: 'u-1',
    createdAt: 'now',
    updatedAt: 'now',
    canEdit: true,
    canManage: true,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('资料空间前端契约', () => {
  it('普通员工与管理员都能进入资料空间', () => {
    expect(canAccessTab(IDENTITY, 'library')).toBe(true);
    expect(canAccessTab({ ...IDENTITY, role: 'platform-admin' }, 'library')).toBe(true);
  });

  it('文本类型同时识别 MIME 与扩展名，二进制不冒充文本', () => {
    expect(isTextLibraryItem({ name: '文档.md', mimeType: 'application/octet-stream' })).toBe(true);
    expect(isTextLibraryItem({ name: '数据.csv', mimeType: 'text/csv' })).toBe(true);
    expect(isTextLibraryItem({ name: '素材.bin', mimeType: 'application/octet-stream' })).toBe(false);
  });

  it('文件上传使用二进制正文和统一错误解析', async () => {
    const file = new Blob(['# 标题'], { type: 'text/markdown' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: {
        id: 'file-1', tenantId: 't-1', space: 'personal', spaceId: 'u-1', kind: 'file', name: '文档.md',
        sizeBytes: 7, sensitivity: 'internal', ownerId: 'u-1', updatedBy: 'u-1', createdAt: 'now', updatedAt: 'now',
      },
    }), { status: 201, headers: { 'content-type': 'application/json' } })));
    const result = await uploadLibraryFile({ file, name: '文档.md', space: 'personal', sensitivity: 'internal', mimeType: 'text/markdown' });

    expect(result.id).toBe('file-1');
    const [url, init] = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/v1/library/files?');
    expect(url).toContain('name=%E6%96%87%E6%A1%A3.md');
    expect(new Headers(init.headers).get('content-type')).toBe('application/octet-stream');
    expect(init.body).toBe(file);
  });

  it('移动到根目录时显式发送 null，而不是漏掉 parentId', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { id: 'file-1' } })));
    await updateLibraryItem('file-1', { parentId: null });
    const [, init] = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ parentId: null });
  });

  it('容量展示按二进制单位换算', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.00 KB');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10.0 MB');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});

describe('资料空间目录树（纯函数）', () => {
  it('按 parentId 拼出层级，目录按名称排序', () => {
    const tree = buildLibraryTree([
      folder('b', '乙目录'),
      folder('a', '甲目录'),
      folder('a1', '甲子目录', 'a'),
    ]);
    expect(tree.map((node) => node.item.id)).toEqual(['a', 'b']);
    expect(tree[0].children.map((node) => node.item.id)).toEqual(['a1']);
    expect(tree[0].children[0].depth).toBe(1);
  });

  it('父目录不可见时把子树提到根，不丢内容', () => {
    const tree = buildLibraryTree([folder('child', '子目录', 'hidden-parent')]);
    expect(tree.map((node) => node.item.id)).toEqual(['child']);
  });

  it('路径按层级拼出面包屑', () => {
    const folders = [folder('root', '根'), folder('mid', '中层', 'root'), folder('leaf', '叶子', 'mid')];
    expect(libraryItemPath(leaf(folders), folders)).toEqual(['根', '中层', '叶子']);
  });

  it('后代集合用于「移动」时排除自己与子孙', () => {
    const folders = [folder('root', '根'), folder('mid', '中层', 'root'), folder('leaf', '叶子', 'mid')];
    expect([...libraryDescendantIds(folders, 'root')].sort()).toEqual(['leaf', 'mid', 'root']);
    expect(libraryDescendantIds(folders, 'leaf').has('leaf')).toBe(true);
    expect(libraryDescendantIds(folders, 'leaf').has('mid')).toBe(false);
  });
});

describe('资料空间密级选项（纯函数）', () => {
  it('可选密级不高于本人密级', () => {
    expect(availableSensitivities('public')).toEqual(['public']);
    expect(availableSensitivities('internal')).toEqual(['public', 'internal']);
    expect(availableSensitivities('confidential')).toEqual(['public', 'internal', 'confidential']);
  });

  it('未知密级按 internal 收敛，不给机密选项', () => {
    expect(availableSensitivities('unknown')).toEqual(['public', 'internal']);
  });
});

function leaf(folders: LibraryItemView[]): LibraryItemView {
  return folders.find((item) => item.id === 'leaf') as LibraryItemView;
}

describe('回收站保留期倒计时（纯函数）', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  it('按 deletedAt + 保留天数计算剩余天数并向上取整', () => {
    // 30 天保留期，删除于 10 天前 ⇒ 剩 20 天
    expect(trashRemainingDays('2026-12-15T12:00:00.000Z', 30, now)).toBe(20);
    // 剩 19 小时 12 分 ⇒ 向上取整 1 天
    expect(trashRemainingDays('2026-11-26T07:12:00.000Z', 30, now)).toBe(1);
    // 剩 1 天 1 小时 ⇒ 向上取整 2 天
    expect(trashRemainingDays('2026-11-26T13:00:00.000Z', 30, now)).toBe(2);
    // 已到期 / 刚好到点 ⇒ 0（即将清理）
    expect(trashRemainingDays('2026-11-25T12:00:00.000Z', 30, now)).toBe(0);
    expect(trashRemainingDays('2026-11-20T12:00:00.000Z', 30, now)).toBe(0);
  });
  it('未开启保留期、缺少/非法 deletedAt 时返回 null', () => {
    expect(trashRemainingDays('2026-12-15T12:00:00.000Z', 0, now)).toBeNull();
    expect(trashRemainingDays(undefined, 30, now)).toBeNull();
    expect(trashRemainingDays('not-a-date', 30, now)).toBeNull();
  });
});

describe('版本对比行级 diff 与成员批量解析（纯函数）', () => {
  it('diffLines 输出 same/removed/added 且保持顺序', () => {
    const rows = diffLines('a\nb\nc', 'a\nB\nc\nd');
    expect(rows).toEqual([
      { type: 'same', text: 'a' },
      { type: 'removed', text: 'b' },
      { type: 'added', text: 'B' },
      { type: 'same', text: 'c' },
      { type: 'added', text: 'd' },
    ]);
    expect(diffLines('', '')).toEqual([]);
    expect(diffLines('', 'new')).toEqual([{ type: 'added', text: 'new' }]);
    expect(diffLines('old', '')).toEqual([{ type: 'removed', text: 'old' }]);
    expect(diffLines('same', 'same')).toEqual([{ type: 'same', text: 'same' }]);
  });

  it('diffLines 超长文本退化为「全部删除 + 全部新增」，不卡死', () => {
    const oldLines = Array.from({ length: 1001 }, (_, i) => `old-${i}`);
    const newLines = Array.from({ length: 1001 }, (_, i) => `new-${i}`);
    const rows = diffLines(oldLines.join('\n'), newLines.join('\n'));
    expect(rows).toHaveLength(2002);
    expect(rows[0]).toEqual({ type: 'removed', text: 'old-0' });
    expect(rows[1001]).toEqual({ type: 'added', text: 'new-0' });
  });

  it('parseMemberBatch 解析合法行并忽略空行/注释，收集非法行错误', () => {
    const parsed = parseMemberBatch([
      '# 团队空间批量授权',
      '',
      'user:u-2:viewer',
      'department：dept-east：editor',
      'user,u-9,owner',
      'user u-8 viewer',
    ].join('\n'));
    expect(parsed.errors).toEqual([]);
    expect(parsed.members).toEqual([
      { subjectType: 'user', subjectId: 'u-2', role: 'viewer' },
      { subjectType: 'department', subjectId: 'dept-east', role: 'editor' },
      { subjectType: 'user', subjectId: 'u-9', role: 'owner' },
      { subjectType: 'user', subjectId: 'u-8', role: 'viewer' },
    ]);

    const bad = parseMemberBatch('user u-2 viewer extra\nrole:u-3:viewer\nuser:u-4:god\nuser:bad id:viewer\nuser::viewer');
    expect(bad.members).toEqual([]);
    expect(bad.errors).toHaveLength(5);
    expect(bad.errors[0]).toContain('第 1 行');
    expect(bad.errors[1]).toContain('主体类型');
    expect(bad.errors[2]).toContain('角色');
  });
});

describe('资料空间批量回滚（前端契约）', () => {
  it('仅可编辑文件进入批量选择，目录/链接/只读项排除且去重', () => {
    const items: Array<Pick<LibraryItemView, 'id' | 'kind' | 'canEdit'>> = [
      { id: 'f1', kind: 'file', canEdit: true },
      { id: 'f2', kind: 'file', canEdit: false },
      { id: 'd1', kind: 'folder', canEdit: true },
      { id: 'l1', kind: 'link', canEdit: true },
      { id: 'f1', kind: 'file', canEdit: true },
      { id: 'f3', kind: 'file', canEdit: true },
    ];
    expect(selectableBatchRestoreIds(items)).toEqual(['f1', 'f3']);
  });

  it('默认历史版本取最高版本号且排除当前版，无历史返回 null', () => {
    expect(latestHistoricalVersion([
      { version: 3, current: true },
      { version: 2, current: false },
      { version: 1, current: false },
    ])).toBe(2);
    expect(latestHistoricalVersion([{ version: 1, current: true }])).toBeNull();
    expect(latestHistoricalVersion([])).toBeNull();
  });

  it('批量回滚请求命中批量接口并原样携带 items', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      data: {
        restored: [{ id: 'f1', version: 1, newVersion: 3 }],
        failed: [{ id: 'f2', version: 1, status: 404, error: 'not_found', message: '文件不存在' }],
        restoredCount: 1,
        failedCount: 1,
      },
    })));
    const result = await restoreLibraryItemVersionsBatch([
      { id: 'f1', version: 1 },
      { id: 'f2', version: 1 },
    ]);
    expect(result.restoredCount).toBe(1);
    expect(result.failed[0]?.message).toBe('文件不存在');
    const [url, init] = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/v1/library/files/versions/batch-restore');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      items: [
        { id: 'f1', version: 1 },
        { id: 'f2', version: 1 },
      ],
    });
  });
});

describe('资料空间 PDF 识别', () => {
  it('按 MIME 或 .pdf 扩展名识别，声明为其它类型的同名文件不误判', () => {
    expect(isPdfLibraryItem({ name: '制度.pdf', mimeType: 'application/pdf' })).toBe(true);
    expect(isPdfLibraryItem({ name: '制度.pdf', mimeType: 'application/x-pdf' })).toBe(true);
    expect(isPdfLibraryItem({ name: '扫描件.pdf', mimeType: 'application/octet-stream' })).toBe(true);
    expect(isPdfLibraryItem({ name: '页面.pdf', mimeType: 'text/html' })).toBe(false);
    expect(isPdfLibraryItem({ name: '说明.md', mimeType: 'text/markdown' })).toBe(false);
  });
});

describe('资料空间 Office 识别', () => {
  it('按 MIME 或扩展名识别 docx/xlsx/pptx，声明为其它类型的同名文件不误判', () => {
    expect(officeLibraryKind({ name: '制度.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })).toBe('docx');
    expect(officeLibraryKind({ name: '预算.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })).toBe('xlsx');
    expect(officeLibraryKind({ name: '汇报.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })).toBe('pptx');
    expect(officeLibraryKind({ name: '制度.docx', mimeType: 'application/octet-stream' })).toBe('docx');
    expect(officeLibraryKind({ name: '页面.docx', mimeType: 'text/html' })).toBeNull();
    expect(isOfficeLibraryItem({ name: '说明.md', mimeType: 'text/markdown' })).toBe(false);
    expect(isOfficeLibraryItem({ name: '制度.pdf', mimeType: 'application/pdf' })).toBe(false);
  });
});

describe('资料空间权限来源摘要与字符级 diff', () => {
  it('权限摘要优先展示达到有效等级的来源（目录继承 / 空间成员 / 个人所有者）', () => {
    expect(libraryAccessSummary({
      effectiveRole: 'viewer',
      sources: [
        { kind: 'space-member', role: 'viewer', spaceId: 'dept-a', effective: true },
        { kind: 'folder-acl', role: 'viewer', folderName: '根目录', depth: 2, effective: true },
      ],
    })).toBe('只读 · 来源：空间成员（viewer） + 目录「根目录」继承（viewer，第 2 级）');
    expect(libraryAccessSummary({
      effectiveRole: 'editor',
      sources: [
        { kind: 'space-member', role: 'viewer', spaceId: 'dept-a', effective: false },
        { kind: 'folder-acl', role: 'editor', folderName: '子目录', depth: 1, effective: true },
      ],
    })).toBe('可编辑 · 来源：目录「子目录」继承（editor）');
    expect(libraryAccessSummary({
      effectiveRole: 'owner',
      sources: [{ kind: 'personal-owner', role: 'owner', effective: true }],
    })).toBe('可管理 · 来源：个人资料所有者');
  });

  it('字符级 diff：保留公共前后缀、标出增删片段，超长退化为整行增删', () => {
    const segments = diffChars('abcXYZdef', 'abc123def');
    expect(segments).toEqual([
      { type: 'same', text: 'abc' },
      { type: 'removed', text: 'XYZ' },
      { type: 'added', text: '123' },
      { type: 'same', text: 'def' },
    ]);
    expect(diffChars('', '新增')).toEqual([{ type: 'added', text: '新增' }]);
    expect(diffChars('删除', '')).toEqual([{ type: 'removed', text: '删除' }]);
    expect(diffChars('相同', '相同')).toEqual([{ type: 'same', text: '相同' }]);
    const longOld = 'x'.repeat(500);
    const longNew = 'y'.repeat(500);
    expect(diffChars(longOld, longNew)).toEqual([
      { type: 'removed', text: longOld },
      { type: 'added', text: longNew },
    ]);
  });
});

describe('字符级 diff 多行配对', () => {
  it('连续多行删 + 多行加按行配对；多出的行保持整行显示', () => {
    const paired = pairDiffRows([
      { type: 'same', text: 'same' },
      { type: 'removed', text: '甲 500 元' },
      { type: 'removed', text: '乙 100 元' },
      { type: 'added', text: '甲 600 元' },
      { type: 'added', text: '乙 200 元' },
      { type: 'added', text: '丙 新增' },
    ]);
    expect(paired.map((row) => row.type)).toEqual(['same', 'removed', 'removed', 'added', 'added', 'added']);
    expect(paired[1]!.segments).toEqual([
      { type: 'same', text: '甲 ' },
      { type: 'removed', text: '5' },
      { type: 'added', text: '6' },
      { type: 'same', text: '00 元' },
    ]);
    expect(paired[2]!.segments?.some((seg) => seg.type === 'removed' && seg.text.includes('1'))).toBe(true);
    expect(paired[4]!.segments?.some((seg) => seg.type === 'added' && seg.text.includes('2'))).toBe(true);
    expect(paired[5]!.segments).toBeUndefined();
    // 单独的删行/加行不配对
    expect(pairDiffRows([{ type: 'removed', text: '仅删' }, { type: 'same', text: 'x' }, { type: 'added', text: '仅加' }]))
      .toEqual([{ type: 'removed', text: '仅删' }, { type: 'same', text: 'x' }, { type: 'added', text: '仅加' }]);
  });
});

describe('回收站到期提醒与待清理清单导出', () => {
  const now = Date.parse('2026-12-27T00:00:00.000Z');
  const trashItems: LibraryItemView[] = [
    {
      ...folder('f-trash', '过期资料'),
      kind: 'file',
      mimeType: 'text/markdown',
      sizeBytes: 12,
      deletedAt: '2026-12-25T00:00:00.000Z',
    },
    {
      ...folder('f-trash-2', '长期资料'),
      kind: 'file',
      mimeType: 'text/markdown',
      sizeBytes: 8,
      deletedAt: '2026-12-20T00:00:00.000Z',
    },
  ];

  it('统计 ≤3 天将到期条目；保留期 0 关闭时返回 0', () => {
    // 保留 5 天：12-25 删除 → 剩余 3 天；12-20 删除 → 剩余 -2→0 天（按函数为 0 天，也 ≤3）
    expect(countTrashExpiringSoon(trashItems, 5, 3, now)).toBe(2); // 12-25→剩余 3 天；12-20→已过期夹到 0 天，二者都 ≤3
    expect(countTrashExpiringSoon(trashItems, 0, 3, now)).toBe(0);
  });

  it('待清理清单 CSV 带 BOM、转义逗号与引号，并标注剩余天数', () => {
    const csv = buildTrashCleanupCsv(trashItems, 5, now);
    const lines = csv.split('\r\n');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(lines[0]).toBe('\uFEFF名称,类型,密级,大小(字节),删除时间,剩余天数,更新人');
    expect(lines[1]).toBe('过期资料,text/markdown,internal,12,2026-12-25T00:00:00.000Z,3,u-1');
    expect(lines[2]).toBe('长期资料,text/markdown,internal,8,2026-12-20T00:00:00.000Z,0,u-1');
    expect(lines[3]).toBe('');

    const tricky: LibraryItemView = { ...trashItems[0]!, id: 'f-tricky', name: '报表, "终版"' };
    expect(buildTrashCleanupCsv([tricky], 5, now).split('\r\n')[1]).toBe(
      '"报表, ""终版""",text/markdown,internal,12,2026-12-25T00:00:00.000Z,3,u-1',
    );
    // 保留期关闭时剩余天数列留空
    expect(buildTrashCleanupCsv([tricky], 0, now).split('\r\n')[1]).toBe(
      '"报表, ""终版""",text/markdown,internal,12,2026-12-25T00:00:00.000Z,,u-1',
    );
  });
});

describe('资料空间 Office Markdown 预览解析', () => {
  it('解析标题、列表、段落与 Markdown 表格（含转义竖线）', () => {
    const blocks = parseOfficeMarkdown([
      '# 费用限额表',
      '',
      '差旅住宿费按城市级别执行上限标准。',
      '',
      '- 一线城市 600 元',
      '- 二线城市 450 元',
      '',
      '| 城市 | 上限 |',
      '| --- | --- |',
      '| 一线 | 600 |',
      '| 说明 | a\\|b |',
    ].join('\n'));
    expect(blocks.map((block) => block.kind)).toEqual(['heading', 'paragraph', 'list', 'table']);
    expect(blocks[0]).toEqual({ kind: 'heading', level: 1, text: '费用限额表' });
    expect(blocks[2]).toEqual({ kind: 'list', items: ['一线城市 600 元', '二线城市 450 元'] });
    expect(blocks[3]).toEqual({
      kind: 'table',
      headers: ['城市', '上限'],
      rows: [['一线', '600'], ['说明', 'a|b']],
    });
  });
});

describe('版本并排对比', () => {
  it('sideBySideDiff 将替换行配对，新增/删除多余行另一侧留空', () => {
    const rows = sideBySideDiff('a\nb\nc', 'a\nB\nc\nd');
    expect(rows).toEqual([
      { left: 'a', right: 'a', leftType: 'same', rightType: 'same' },
      { left: 'b', right: 'B', leftType: 'removed', rightType: 'added' },
      { left: 'c', right: 'c', leftType: 'same', rightType: 'same' },
      { left: undefined, right: 'd', leftType: 'empty', rightType: 'added' },
    ]);
    expect(sideBySideDiff('x\ny    ', 'x')[1]).toEqual({
      left: 'y    ', right: undefined, leftType: 'removed', rightType: 'empty',
    });
    expect(sideBySideDiff('', '')).toEqual([]);
  });
});
