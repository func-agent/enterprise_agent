/**
 * 工作流资源清单 —— 工具目录与虚拟模型。
 *
 * 两者都来自网关（不是 Agent 内核）：工具经网关暴露的 MCP 目录，
 * 模型经网关的虚拟模型白名单。后端**不允许**在工作流里写真实厂商与密钥，
 * 前端因此只提供虚拟模型下拉框。
 */
import { useEffect, useMemo, useState } from 'react';
import { ApiError, listModels, listMcpTools } from '../api';

/** 节点配置表单用的工具选项。 */
export interface WorkflowToolOption {
  serverId: string;
  name: string;
  description: string;
  requiresConfirmation: boolean;
  readOnly: boolean;
}

export function useWorkflowResources(onUnauthorized: () => void): {
  tools: WorkflowToolOption[];
  models: string[];
} {
  const [tools, setTools] = useState<WorkflowToolOption[]>([]);
  const [models, setModels] = useState<string[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([listMcpTools(controller.signal), listModels(controller.signal)])
      .then(([toolList, modelList]) => {
        setTools(
          toolList.map((tool) => ({
            serverId: tool.server_id,
            name: tool.name,
            description: tool.description,
            requiresConfirmation: tool.requires_confirmation,
            readOnly: tool.read_only === true,
          })),
        );
        // 虚拟模型的 `id` 就是模型名（网关 /v1/models 的 id 取自模型 name）
        setModels(modelList.map((model) => model.id));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        // 拉取失败不阻塞编辑 —— 只是下拉框为空，保存时服务端会照常校验。
      });
    return () => controller.abort();
  }, [onUnauthorized]);

  return useMemo(() => ({ tools, models }), [tools, models]);
}
