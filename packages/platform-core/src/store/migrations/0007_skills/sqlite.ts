import { SKILL_SQLITE_DDL } from '../../skill.js';

/**
 * 技能表（SQLite）。
 *
 * DDL 直接复用 `store/skill.ts` 里的常量 —— init() 的实时建表与迁移脚本
 * **必须是同一份文本**，否则结构 diff 引擎会报「多表/少表」。
 */
export const SQL = SKILL_SQLITE_DDL;
