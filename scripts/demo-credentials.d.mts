/**
 * `demo-credentials.mjs` 的类型声明（它是 .mjs，TS 侧没有 .d.ts ⇒ 补一份）。
 *
 * 只声明 TS 脚本真正用到的导出；`.mjs` 本体仍是运行时事实来源。
 */
export declare function parseEnvFile(path: string): Record<string, string>;
export declare function requiredPassword(name: string): string;
export declare function passwordVarName(username: string): string;
export declare function legacyPrimaryAccount(): string;
export declare function passwordCandidates(username: string, legacyOwner?: string): string[];
export declare function legacyMigrationHint(username: string, legacyOwner?: string): string;
export declare function requiredPasswordFor(username: string, legacyOwner?: string): string;
