import type { AgentTool } from '@earendil-works/pi-agent-core';
import Type from 'typebox';
import type { AgentCapability } from '@/lib/agentPlatform';
import { listCustomWorkflows, readCustomWorkflowForEdit } from '@/lib/customWorkflows';
import {
  inspectComfyHistory,
  queryComfyNodes,
  validateAndSaveWorkflow,
} from '@/lib/tauri-ipc';
import { inspectWorkflowHealth } from '@/lib/workflowDoctor';
import type { StudioState } from '@/stores/types';

interface WorkflowToolsContext {
  getState: () => StudioState;
  endpoint: string;
  readOnlyOnly?: boolean;
}

const queryNodesParams = Type.Object({
  query: Type.Optional(Type.String({ description: '按节点类名、显示名或分类模糊搜索（例如 KSampler、LoRA、IPAdapter、ControlNet）' })),
  classTypes: Type.Optional(Type.Array(Type.String(), { maxItems: 5, description: '精确查询 1–5 个节点 class_type 的完整输入输出签名' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
}, { additionalProperties: false });

const readWorkflowParams = Type.Object({
  workflowId: Type.Optional(Type.String({ description: 'custom:... 工作流 ID；省略时返回已保存工作流列表' })),
}, { additionalProperties: false });

const diagnoseWorkflowParams = Type.Object({
  mode: Type.Optional(Type.Union([Type.Literal('static'), Type.Literal('history')], { description: 'static（默认）检查缺失节点/模型/断链；history 读取 ComfyUI /history 执行报错堆栈' })),
  workflowId: Type.Optional(Type.String({ description: 'mode=static 时要诊断的自定义工作流 ID' })),
  workflowJson: Type.Optional(Type.String({ description: 'mode=static 时直接传入待诊断的 ComfyUI API / 画布 JSON' })),
  promptId: Type.Optional(Type.String({ description: 'mode=history 时精确查询某次 prompt_id 的执行详情（传此项自动切到 history）' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: 'mode=history 时最多返回的最近记录数' })),
}, { additionalProperties: false });

const saveWorkflowParams = Type.Object({
  dryRun: Type.Optional(Type.Boolean({ description: '默认 true（仅校验不保存）；确认通过后设为 false 才写入工作流库并弹审批' })),
  id: Type.Optional(Type.String({ description: '覆盖已有工作流时传 custom:... ID；新建时省略' })),
  name: Type.Optional(Type.String({ description: '保存到工作流库的名称（dryRun=false 时必填）' })),
  workflowJson: Type.String({ minLength: 2, description: 'ComfyUI API 格式工作流 JSON 字符串' }),
  outputId: Type.Optional(Type.String({ description: '可选 SaveImage 节点 ID（省略时自动识别）' })),
  bindings: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: '可选字段绑定覆盖' })),
  selectAfterSave: Type.Optional(Type.Boolean({ description: '保存后是否立即设为输入舱当前工作流' })),
}, { additionalProperties: false });

function summarizeWorkflowNodes(workflowJson: string): { count: number; summary: string[] } {
  try {
    const parsed = JSON.parse(workflowJson) as Record<string, unknown>;
    const entries = Object.entries(parsed).filter(
      ([, v]) => v && typeof v === 'object' && typeof (v as Record<string, unknown>).class_type === 'string',
    );
    return {
      count: entries.length,
      summary: entries.slice(0, 20).map(([id, node]) => {
        const rec = node as Record<string, unknown>;
        const meta = rec._meta as Record<string, unknown> | undefined;
        const label = typeof meta?.title === 'string' && meta.title ? ` (${meta.title})` : '';
        return `#${id} ${String(rec.class_type)}${label}`;
      }),
    };
  } catch {
    return { count: 0, summary: ['（JSON 无法解析）'] };
  }
}

export function createComfyWorkflowCapability({
  getState,
  endpoint,
  readOnlyOnly = false,
}: WorkflowToolsContext): AgentCapability {
  const queryNodes: AgentTool<typeof queryNodesParams> = {
    name: 'query_comfy_nodes',
    label: '检索 ComfyUI 节点签名',
    description: '查询目标 ComfyUI 已注册节点的输入参数、下拉可选项和输出端口（支持本机与云端）。搭建或修复工作流前先调用核对节点签名。',
    parameters: queryNodesParams,
    execute: async (_id, args) => ({
      content: [{
        type: 'text',
        text: JSON.stringify(await queryComfyNodes({
          endpoint,
          query: args.query,
          classTypes: args.classTypes,
          limit: args.limit,
        })),
      }],
      details: undefined,
    }),
  };

  const readWorkflow: AgentTool<typeof readWorkflowParams> = {
    name: 'read_workflow_json',
    label: '读取工作流 API JSON',
    description: '读取 Ekaki 工作流库中已保存的原始工作流 JSON、输出节点和已开放绑定；省略 workflowId 时列出清单。',
    parameters: readWorkflowParams,
    execute: async (_id, args) => {
      if (!args.workflowId?.trim()) {
        return {
          content: [{ type: 'text', text: JSON.stringify(await listCustomWorkflows()) }],
          details: undefined,
        };
      }
      const data = await readCustomWorkflowForEdit(args.workflowId.trim());
      return {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        details: undefined,
      };
    },
  };

  const diagnoseWorkflow: AgentTool<typeof diagnoseWorkflowParams> = {
    name: 'diagnose_workflow',
    label: '诊断工作流缺失节点与运行报错',
    description: '诊断 ComfyUI 工作流问题：mode=static（默认）调用工作流体检引擎检查缺失节点（含 Manager 候选包）、缺失模型和断链；mode=history 读取目标 ComfyUI /history 最近的运行状态、精确报错节点 ID、异常消息和精简 traceback。',
    parameters: diagnoseWorkflowParams,
    execute: async (_id, args) => {
      if (args.mode === 'history' || Boolean(args.promptId?.trim())) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(await inspectComfyHistory({
              endpoint,
              promptId: args.promptId,
              limit: args.limit,
            })),
          }],
          details: undefined,
        };
      }
      let rawJson = args.workflowJson?.trim();
      if (!rawJson && args.workflowId?.trim()) {
        const wf = await readCustomWorkflowForEdit(args.workflowId.trim());
        rawJson = wf.workflowJson;
      }
      if (!rawJson) {
        const selected = getState().selectedComfyWorkflow;
        if (selected.startsWith('custom:')) {
          const wf = await readCustomWorkflowForEdit(selected);
          rawJson = wf.workflowJson;
        }
      }
      if (!rawJson) throw new Error('请提供 workflowId / workflowJson，或传 mode="history" 查看最近执行报错。');
      const report = await inspectWorkflowHealth(rawJson, endpoint, null);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            title: report.title,
            comfyOnline: report.comfyOnline,
            convertibleToApi: report.convertibleToApi,
            conversionError: report.conversionError,
            summary: report.summary,
            missingNodes: report.missingNodes.slice(0, 30),
            missingModels: report.models.filter((m) => m.status !== 'ok').slice(0, 30),
            uncertainties: report.uncertainties.slice(0, 15),
          }),
        }],
        details: undefined,
      };
    },
  };

  const saveWorkflow: AgentTool<typeof saveWorkflowParams> = {
    name: 'save_workflow',
    label: '校验并保存工作流',
    description: '对照目标 ComfyUI /object_info 校验 API 工作流 JSON（节点是否存在、连线槽位越界、必填项、下拉值与 SaveImage 节点）。默认 dryRun=true 仅校验不保存；确认通过后以 dryRun=false 写入 Ekaki 工作流库（自动绑定可编辑字段，保存前会弹审批预览）。',
    parameters: saveWorkflowParams,
    execute: async (_id, args) => {
      if (args.dryRun !== false) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(await validateAndSaveWorkflow({
              endpoint,
              name: args.name?.trim() || 'preview',
              workflowJson: args.workflowJson,
              outputId: args.outputId,
              bindings: args.bindings,
              validateOnly: true,
            })),
          }],
          details: undefined,
        };
      }
      if (readOnlyOnly) throw new Error('本轮仅提供只读工作流诊断与建议，不写入工作流库。');
      if (!args.name?.trim()) throw new Error('保存工作流时请提供非空 name。');
      const result = await validateAndSaveWorkflow({
        endpoint,
        id: args.id,
        name: args.name.trim(),
        workflowJson: args.workflowJson,
        outputId: args.outputId,
        bindings: args.bindings,
        validateOnly: false,
      });
      if (result.valid && result.saved && args.selectAfterSave) {
        getState().setSelectedComfyWorkflow(result.saved.id);
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: undefined,
      };
    },
  };

  const tools: AgentCapability['tools'] = [
    { tool: queryNodes, requiresApproval: false, scope: `读取 ComfyUI（${endpoint}）节点签名。` },
    { tool: readWorkflow, requiresApproval: false, scope: '读取已保存的自定义工作流 JSON。' },
    { tool: diagnoseWorkflow, requiresApproval: false, scope: `检查工作流缺失节点与模型，或读取 ComfyUI（${endpoint}）执行历史与报错。` },
    {
      tool: saveWorkflow,
      requiresApproval: (rawArgs) => (rawArgs as { dryRun?: boolean })?.dryRun === false,
      disabledReason: (rawArgs) => readOnlyOnly && (rawArgs as { dryRun?: boolean })?.dryRun === false
        ? '本轮仅提供只读工作流诊断与建议，不写入工作流库。'
        : undefined,
      scope: `校验候选工作流 JSON（${endpoint}），确认后写入 Ekaki 自定义工作流库。`,
      codingApproval: (rawArgs) => {
        const args = rawArgs as { id?: string; name?: string; workflowJson: string };
        const info = summarizeWorkflowNodes(args.workflowJson);
        return {
          kind: 'workflow',
          name: args.name?.trim() || '未命名工作流',
          isUpdate: Boolean(args.id),
          nodeCount: info.count,
          nodeSummary: info.summary,
        };
      },
    },
  ];

  return {
    tools,
    instructions: [
      '搭建或修复 ComfyUI 工作流时，先用 query_comfy_nodes 核对节点输入输出签名，用 read_workflow_json 读取已保存的工作流，用 diagnose_workflow 定位缺失节点/模型/断链或读取 ComfyUI 执行报错；确认修复后用 save_workflow 校验（默认 dryRun 仅校验），校验通过再以 dryRun=false 写入工作流库（需用户审批）。',
    ].join('\n'),
  };
}
