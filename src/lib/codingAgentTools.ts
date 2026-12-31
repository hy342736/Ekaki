import type { AgentTool } from '@earendil-works/pi-agent-core';
import Type from 'typebox';
import type { CodingDiffLine } from '@/lib/agentPermissions';
import type { AgentCapability } from '@/lib/agentPlatform';
import {
  codingEditFile,
  codingKillCommand,
  codingListDir,
  codingReadFile,
  codingRunCommand,
  codingSearchFiles,
  codingWriteFile,
} from '@/lib/tauri-ipc';
import type { StudioState } from '@/stores/types';

interface CodingToolsContext {
  getState: () => StudioState;
  sessionId: string;
  activeProjectId: string | null;
  comfyEndpoint: string;
  comfyInstallPath: string;
}

const readParams = Type.Object({
  path: Type.String({ minLength: 1, description: '要读取的文件或要浏览的目录绝对路径' }),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 49152 })),
  maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
  maxEntries: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
}, { additionalProperties: false });

const searchFilesParams = Type.Object({
  root: Type.String({ minLength: 1, description: '搜索根目录绝对路径' }),
  pattern: Type.String({ minLength: 1, description: '要搜索的关键词文本' }),
  caseSensitive: Type.Optional(Type.Boolean()),
  glob: Type.Optional(Type.String({ description: '可选文件名通配符（如 *.py、*.json）' })),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
}, { additionalProperties: false });

const writeFileParams = Type.Object({
  path: Type.String({ minLength: 1, description: '要新建或覆盖写入的本机文件绝对路径' }),
  content: Type.String({ description: '完整文件内容（UTF-8）' }),
  createDirs: Type.Optional(Type.Boolean({ description: '父目录不存在时自动创建，默认 true' })),
}, { additionalProperties: false });

const editFileParams = Type.Object({
  path: Type.String({ minLength: 1, description: '要修改的本机文本文件绝对路径' }),
  edits: Type.Array(Type.Object({
    target: Type.String({ minLength: 1, description: '文件中唯一匹配的原文片段' }),
    replacement: Type.String({ description: '替换后的新内容' }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 20 }),
  replaceAll: Type.Optional(Type.Boolean({ description: '是否替换全部匹配项，默认 false' })),
}, { additionalProperties: false });

const runCommandParams = Type.Object({
  command: Type.String({ minLength: 1, description: '在本机 PowerShell（Windows）或 sh 执行的命令' }),
  cwd: Type.Optional(Type.String({ description: '执行工作目录（省略时默认项目目录或 ComfyUI 安装目录）' })),
  timeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 600, description: '超时秒数，默认 60' })),
}, { additionalProperties: false });

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(error);
}

function buildWriteDiffLines(content: string): CodingDiffLine[] {
  const lines = content.split(/\r?\n/);
  const cap = 60;
  const shown = lines.slice(0, cap).map((text): CodingDiffLine => ({ kind: 'add', text }));
  if (lines.length > cap) {
    shown.push({ kind: 'meta', text: `...（还有 ${lines.length - cap} 行未展开）` });
  }
  return shown;
}

function buildEditDiffLines(edits: Array<{ target: string; replacement: string }>): CodingDiffLine[] {
  const result: CodingDiffLine[] = [];
  edits.forEach((edit, idx) => {
    if (edits.length > 1) result.push({ kind: 'meta', text: `@@ 修改 #${idx + 1} @@` });
    for (const line of edit.target.split(/\r?\n/).slice(0, 30)) {
      result.push({ kind: 'del', text: line });
    }
    for (const line of edit.replacement.split(/\r?\n/).slice(0, 30)) {
      result.push({ kind: 'add', text: line });
    }
  });
  return result.slice(0, 120);
}

export function createCodingAgentCapability({
  getState,
  activeProjectId,
  comfyEndpoint,
  comfyInstallPath,
}: CodingToolsContext): AgentCapability {
  const defaultCwd = () => {
    const state = getState();
    const project = activeProjectId ? state.projects.find((p) => p.id === activeProjectId) : undefined;
    return project?.folderPath?.trim() || comfyInstallPath.trim() || undefined;
  };
  const resolvedCwds = new WeakMap<object, string | undefined>();
  const resolveCwd = (args: { cwd?: string }) => {
    if (resolvedCwds.has(args)) return resolvedCwds.get(args);
    const cwd = args.cwd?.trim() || defaultCwd();
    resolvedCwds.set(args, cwd);
    return cwd;
  };
  const detectHighRiskCommand = (command: string): string | undefined => {
    if (/\b(?:Remove-Item\b[^\n]*-Recurse|rm\s+-[^\n]*r|format(?:\.com)?\s+[a-z]:|reg\s+delete|del\s+\/[sqf]|rmdir\s+\/s|diskpart|shutdown\b|Stop-Computer|Clear-Content)\b/i.test(command)) {
      return '检测到高危或不可逆删除/系统级命令，请仔细核对目标路径与影响范围后再批准。';
    }
    return undefined;
  };

  const readLocal: AgentTool<typeof readParams> = {
    name: 'read_local',
    label: '读取本机文件或目录',
    description: '读取本机 UTF-8 文本文件（可按行号区间，自动拒绝二进制与超大文件），或浏览目录下的子目录和文件（自动跳过 .git、node_modules、target、__pycache__）。',
    parameters: readParams,
    execute: async (_id, args) => {
      const wantsDirectory = args.maxDepth !== undefined || args.maxEntries !== undefined;
      const wantsFile = args.startLine !== undefined || args.endLine !== undefined || args.maxBytes !== undefined;
      if (wantsDirectory && wantsFile) {
        throw new Error('不能同时传入目录参数（maxDepth/maxEntries）和文件行号参数（startLine/endLine/maxBytes）。');
      }
      if (wantsDirectory) {
        const res = await codingListDir({ path: args.path, maxDepth: args.maxDepth, maxEntries: args.maxEntries });
        return { content: [{ type: 'text', text: JSON.stringify({ kind: 'directory', ...res }) }], details: undefined };
      }
      if (wantsFile) {
        const res = await codingReadFile({
          path: args.path,
          startLine: args.startLine,
          endLine: args.endLine,
          maxBytes: args.maxBytes,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ kind: 'file', ...res }) }], details: undefined };
      }
      try {
        const res = await codingReadFile({ path: args.path });
        return { content: [{ type: 'text', text: JSON.stringify({ kind: 'file', ...res }) }], details: undefined };
      } catch (error) {
        if (!/目标不是普通文件|EISDIR|is a directory/i.test(errorMessage(error))) throw error;
        const res = await codingListDir({ path: args.path });
        return { content: [{ type: 'text', text: JSON.stringify({ kind: 'directory', ...res }) }], details: undefined };
      }
    },
  };

  const searchFiles: AgentTool<typeof searchFilesParams> = {
    name: 'search_local',
    label: '搜索本机文件',
    description: '在本机目录中递归检索包含指定关键词的文本文件与行号（支持 *.py 等通配符）。',
    parameters: searchFilesParams,
    execute: async (_id, args) => ({
      content: [{ type: 'text', text: JSON.stringify(await codingSearchFiles(args)) }],
      details: undefined,
    }),
  };

  const writeFile: AgentTool<typeof writeFileParams> = {
    name: 'write_local_file',
    label: '写入本机文件',
    description: '新建或覆盖写入本机文本文件（原子写入，执行前需要用户审批预览）。',
    parameters: writeFileParams,
    execute: async (_id, args) => ({
      content: [{ type: 'text', text: JSON.stringify(await codingWriteFile(args)) }],
      details: undefined,
    }),
  };

  const editFile: AgentTool<typeof editFileParams> = {
    name: 'edit_local_file',
    label: '编辑本机文件',
    description: '按精确匹配片段修改本机 UTF-8 文本文件（原子生效，执行前展示 Diff 审批）。',
    parameters: editFileParams,
    execute: async (_id, args) => ({
      content: [{ type: 'text', text: JSON.stringify(await codingEditFile(args)) }],
      details: undefined,
    }),
  };

  const runCommand: AgentTool<typeof runCommandParams> = {
    name: 'run_command',
    label: '执行本机终端命令',
    description: '在用户本机（Windows PowerShell）执行终端命令（如调用 ComfyUI Python 装包、git clone 节点、排查日志）。注意：始终在用户本机执行，不会在远端云主机上执行。',
    parameters: runCommandParams,
    execute: async (_id, args, signal) => {
      const runId = crypto.randomUUID();
      const onAbort = () => {
        void codingKillCommand(runId).catch(() => {});
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await codingRunCommand({
          command: args.command,
          cwd: resolveCwd(args),
          timeoutSec: args.timeoutSec,
          runId,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(res) }],
          details: undefined,
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };

  const isRemoteComfy = /^https?:\/\//i.test(comfyEndpoint) &&
    !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[\:\:1\])(?::|\/|$)/i.test(comfyEndpoint);

  return {
    tools: [
      { tool: readLocal, requiresApproval: false, scope: '读取本机文本文件内容或目录结构。' },
      { tool: searchFiles, requiresApproval: false, scope: '在本机目录检索文件内容。' },
      {
        tool: writeFile,
        requiresApproval: true,
        scope: '在本机新建或覆盖写入文件，请核对路径与内容预览。',
        codingApproval: (rawArgs) => {
          const args = rawArgs as { path: string; content: string };
          const lineCount = args.content.split(/\r?\n/).length;
          return {
            kind: 'write',
            path: args.path,
            summary: `${lineCount} 行 · ${args.content.length} 字符`,
            diffLines: buildWriteDiffLines(args.content),
          };
        },
      },
      {
        tool: editFile,
        requiresApproval: true,
        scope: '修改本机文件，请核对路径与变更 Diff。',
        codingApproval: (rawArgs) => {
          const args = rawArgs as { path: string; edits: Array<{ target: string; replacement: string }> };
          return {
            kind: 'edit',
            path: args.path,
            summary: `${args.edits.length} 处替换`,
            diffLines: buildEditDiffLines(args.edits),
          };
        },
      },
      {
        tool: runCommand,
        requiresApproval: true,
        scope: isRemoteComfy
          ? '注意：该命令将在你的本机电脑执行（并非远端云主机）。请核对完整命令后允许。'
          : '在你的本机电脑执行终端命令。请核对工作目录与完整命令后允许。',
        codingApproval: (rawArgs) => {
          const args = rawArgs as { command: string; cwd?: string; timeoutSec?: number };
          return {
            kind: 'command',
            command: args.command,
            cwd: resolveCwd(args),
            timeoutSec: args.timeoutSec ?? 60,
            highRiskReason: detectHighRiskCommand(args.command),
            remoteHostWarning: isRemoteComfy
              ? '当前 ComfyUI 为远端地址；此命令只会在你本机 Windows 电脑执行，无法操作云主机。'
              : undefined,
          };
        },
      },
    ],
    instructions: [
      '你具备本机通用文件读写与终端执行能力（read_local / search_local / write_local_file / edit_local_file / run_command），可在用户批准下协助排查错误、安装插件依赖、修改配置或编写脚本。',
      '修改前先读取确认现状；写入已有超过 200 行的文件必须改用 edit_local_file；非完全访问模式下写文件与终端命令会由用户弹窗确认，严禁读取、打印或外发任何 API Key、密钥环或系统凭据。run_command 始终运行在用户本机而非远端云主机。',
      ...(isRemoteComfy
        ? ['当前连接的是远端 ComfyUI：禁止建议或执行本机 pip install / git clone 来修复远端缺失节点；请引导用户在云主机上处理或通过 ComfyUI-Manager 安装。']
        : []),
    ].join('\n'),
  };
}
