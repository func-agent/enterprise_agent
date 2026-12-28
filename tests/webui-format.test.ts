import { describe, expect, it } from 'vitest';
import { approvalStatusLabel, auditStatusLabel, localDateTimeToIso, sensitivityTone } from '../apps/webui/src/format';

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
