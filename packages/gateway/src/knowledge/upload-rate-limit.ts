/** 兼容旧导入路径：通用滑动窗口限流已下沉到 platform-core（upload-rate-limit* 为别名）。 */
export {
  SlidingWindowRateLimiter as UploadRateLimiter,
  type RateLimitResult as UploadRateLimitResult,
  type RateLimiter as KnowledgeRateLimiter,
} from '@eap/platform-core';
