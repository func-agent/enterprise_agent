/** 差分实验：修改制度 → 验证结论翻转 → 无论成败都恢复原制度。 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

function run(script, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [resolve(HERE, script), ...args], {
      stdio: 'inherit',
      env: process.env,
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${script} 退出码 ${code ?? '未知'}`));
    });
  });
}

async function main() {
  if (!process.env.EAP_WORKFLOW_ID) throw new Error('请先通过 setup-workflow.mjs 设置 EAP_WORKFLOW_ID');
  if (process.env.EAP_DEMO_ALLOW_WRITE !== '1') {
    throw new Error('差分实验会临时修改知识库，请确认演示环境并设置 EAP_DEMO_ALLOW_WRITE=1');
  }
  const doc = 'policy-expense-7-hotel';
  const original = '其他职级每人每晚不超过400元';
  const changed = '其他职级每人每晚不超过800元';
  let patched = false;
  let failure;
  let restoreFailure;
  try {
    await run('patch-policy-doc.mjs', [doc, original, changed]);
    patched = true;
    await run('verify-policy-grounding.mjs', ['caseBdiff']);
  } catch (error) {
    failure = error;
  } finally {
    if (patched) {
      try {
        await run('patch-policy-doc.mjs', [doc, changed, original]);
      } catch (error) {
        restoreFailure = error;
      }
    }
  }
  if (restoreFailure) console.error(`制度恢复失败：${restoreFailure.message}`);
  if (failure) throw failure;
  if (restoreFailure) throw new Error('差分验证未完成，且原制度未能恢复');
  console.log('差分验证完成，制度已恢复为 400 元/晚');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
