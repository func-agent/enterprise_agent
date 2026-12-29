/**
 * 兼容旧导入路径的薄封装：实现已下沉到 @eap/auth-middleware，
 * 网关与 Agent Core 共用同一份外部用户撤权基线逻辑。
 */
export {
  ExternalBaselineService,
  createExternalBaselineMiddleware,
  fetchKeycloakUserForBaseline,
  type BaselineUserState,
  type ExternalBaselineDeps,
  type ExternalBaselineOptions,
} from '@eap/auth-middleware';
