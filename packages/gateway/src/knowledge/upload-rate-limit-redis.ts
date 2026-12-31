/** 兼容旧导入路径：Redis 滑动窗口限流实现已下沉到 platform-core。 */
export {
  RedisSlidingWindowRateLimiter as RedisUploadRateLimiter,
  type RedisRateLimiterOptions as RedisUploadRateLimiterOptions,
} from '@eap/platform-core';
