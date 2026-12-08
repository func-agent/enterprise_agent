/**
 * **凭证主密钥的解析**（Batch 2 / C3）—— 网关侧的装配点。
 *
 * ## 来源优先级与「不许猜」
 *
 * | 情况 | 结论 |
 * |---|---|
 * | 只配 `EAP_CREDENTIAL_MASTER_KEY` | 用环境变量里的值 |
 * | 只配 `EAP_CREDENTIAL_MASTER_KEY_FILE` | 用文件里的值（**一个字节都不改**） |
 * | **两处都配** | **来源歧义 → 拒绝**（不知道该用哪把，比只配一处更危险） |
 * | 都没配 | 缺失 → 控制台写入禁用（fail closed），已存凭证降级为不可用 |
 *
 * ## 失败时只暴露「原因类别」
 *
 * 健康检查与就绪报告里出现的是 `too_short` / `invisible_characters` 这类**类别**，
 * 不是密钥、也不是密钥的长度或前缀 ——
 * 状态接口本身不能成为密钥的侧信道。
 */
import {
  buildKeyring,
  config,
  createLogger,
  readMasterKeyFile,
  validateMasterKey,
  type Keyring,
  type MasterKeyProblem,
} from '@eap/platform-core';

const log = createLogger('gateway:master-key');

/** 主密钥状态。 */
export type MasterKeyStatus =
  /** 可用。 */
  | 'ok'
  /** 没配。 */
  | 'missing'
  /** 配了但不合格（形态不对 / 文件读不了 / 来源歧义）。 */
  | 'invalid';

export interface MasterKeyState {
  status: MasterKeyStatus;
  /** 不合格时的原因类别（**不含密钥**）。 */
  problem?: MasterKeyProblem;
  /** 面向人的说明（**不含密钥**）。 */
  message?: string;
  /** 可用时的密钥环。 */
  ring?: Keyring;
  /**
   * 历史密钥文件的问题（**不阻断启动**）。
   *
   * 一个历史密钥文件读不了 → 双读窗口少了一把钥匙 →
   * 用那把钥匙加密的存量密文会解不开。所以必须**可见**：
   * 记在这里 → 就绪报告出一条 warning → 运维看得见。
   */
  previousProblems: string[];
}

/**
 * 解析当前主密钥 + 历史密钥，组装密钥环。
 *
 * **纯同步、无副作用**（除了读文件）—— 便于测试与在就绪报告里复用。
 */
export function resolveMasterKey(): MasterKeyState {
  const fromEnv = config.gateway.credentialMasterKey;
  const fromFile = config.gateway.credentialMasterKeyFile;

  if (fromEnv && fromFile) {
    return {
      status: 'invalid',
      problem: 'ambiguous_source',
      message:
        'EAP_CREDENTIAL_MASTER_KEY 与 EAP_CREDENTIAL_MASTER_KEY_FILE 同时配置，无法判断该用哪一把；请只保留一处。',
      previousProblems: [],
    };
  }

  let currentKey = '';
  if (fromFile) {
    const result = readMasterKeyFile(fromFile);
    if (!result.ok) {
      return { status: 'invalid', problem: result.problem, message: result.message, previousProblems: [] };
    }
    currentKey = result.key;
  } else if (fromEnv) {
    const validation = validateMasterKey(fromEnv);
    if (!validation.ok) {
      return {
        status: 'invalid',
        problem: validation.problem,
        message: validation.message,
        previousProblems: [],
      };
    }
    currentKey = fromEnv;
  } else {
    return { status: 'missing', problem: 'missing', previousProblems: [] };
  }

  // 历史密钥：读不到的**不阻断启动**，但必须被记下来。
  const previousProblems: string[] = [];
  const previousKeys: string[] = [];
  for (const path of config.gateway.credentialPreviousKeyFiles) {
    const result = readMasterKeyFile(path);
    if (!result.ok) {
      previousProblems.push(result.message);
      continue;
    }
    previousKeys.push(result.key);
  }

  return {
    status: 'ok',
    ring: buildKeyring(currentKey, previousKeys),
    previousProblems,
  };
}

/** 把主密钥状态记进日志 —— **只记类别，不记密钥**。 */
export function logMasterKeyState(state: MasterKeyState): void {
  if (state.status === 'ok') {
    log.info('凭证主密钥就绪', {
      previousKeys: state.ring?.previous.length ?? 0,
      keyId: state.ring?.current.kid,
    });
    for (const problem of state.previousProblems) {
      log.warn('历史主密钥不可用（双读窗口少了一把钥匙）', { detail: problem });
    }
    return;
  }
  log.warn('凭证主密钥不可用（控制台写入已禁用）', {
    status: state.status,
    problem: state.problem,
    detail: state.message,
  });
}
