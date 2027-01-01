/**
 * 外部身份接入固定三家预设（钉钉 / 飞书 / 企业微信）。
 *
 * 平台侧只暴露这三家快捷入口；alias 必须与 Keycloak identityProvider 的 alias 及
 * `deploy/compose/keycloak/idp-templates/<alias>.json` 模板保持一致。
 */
import type { ExternalIdpEntry, ExternalIdpSettings } from './types';

export const EXTERNAL_IDP_PRESETS = [
  {
    alias: 'dingtalk',
    label: '钉钉',
    description: '钉钉开放平台企业应用，经 Keycloak Identity Broker 完成登录。',
    template: 'deploy/compose/keycloak/idp-templates/dingtalk.json',
  },
  {
    alias: 'feishu',
    label: '飞书',
    description: '飞书开放平台 OIDC 应用，经 Keycloak Identity Broker 完成登录。',
    template: 'deploy/compose/keycloak/idp-templates/feishu.json',
  },
  {
    alias: 'wecom',
    label: '企业微信',
    description: '企业微信（OIDC 或经模板配置的代理身份源），经 Keycloak 完成登录。',
    template: 'deploy/compose/keycloak/idp-templates/wecom.json',
  },
] as const;

export type ExternalIdpPreset = (typeof EXTERNAL_IDP_PRESETS)[number];
export type ExternalIdpAlias = ExternalIdpPreset['alias'];

/** 当前生效列表中是否已接入某家预设。 */
export function isExternalIdpConnected(settings: ExternalIdpSettings | null, alias: ExternalIdpAlias): boolean {
  return Boolean(settings?.effective.some((entry) => entry.alias === alias));
}

/**
 * 计算点击接入/取消接入后要保存的托管列表：
 * - 仅保留三家预设，显示名统一使用固定名称；
 * - 切换某一家时保留其余已经接入的预设，不会顺手把别家关掉；
 * - 未识别来源不会写入托管列表（固定三家口径）。
 */
export function toggleExternalIdpPreset(
  settings: ExternalIdpSettings | null,
  alias: ExternalIdpAlias,
  connect: boolean,
): ExternalIdpEntry[] {
  const connected = new Set((settings?.effective ?? []).map((entry) => entry.alias));
  if (connect) connected.add(alias);
  else connected.delete(alias);
  return EXTERNAL_IDP_PRESETS
    .filter((preset) => connected.has(preset.alias))
    .map((preset) => ({ alias: preset.alias, label: preset.label }));
}
