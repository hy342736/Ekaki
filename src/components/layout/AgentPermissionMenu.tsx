import * as Menu from '@radix-ui/react-dropdown-menu';
import { Check, CirclePlay, ShieldCheck, TriangleAlert } from 'lucide-react';
import { agentPermissionModes, type AgentPermissionMode } from '@/lib/agentPermissions';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

export const permissionModes = {
  ask: { label: '每次询问', description: 'Agent 调用工具或执行指令前先问你。', icon: ShieldCheck },
  auto: { label: '自动审批', description: '放行本机查询及工作区规则，联网搜索、提交生图、启动程序或访问远程 ComfyUI 前询问。', icon: CirclePlay },
  full: { label: '完全访问', description: '直接执行全部工具（含本机文件写改与终端命令）不再弹窗；高危操作请谨慎开启，原生联网搜索可能额外计费。', icon: TriangleAlert },
} satisfies Record<AgentPermissionMode, { label: string; description: string; icon: typeof ShieldCheck }>;

export function AgentPermissionOptions() {
  const mode = useStudioStore((state) => state.agentPermissionMode);
  const setMode = useStudioStore((state) => state.setAgentPermissionMode);
  return (
    <Menu.RadioGroup value={mode} aria-label="Agent 工具权限">
      {agentPermissionModes.map((value) => {
        const { label, description, icon: ModeIcon } = permissionModes[value];
        return (
          <Menu.RadioItem
            key={value}
            value={value}
            onSelect={() => setMode(value)}
            className="grid cursor-pointer grid-cols-[1rem_minmax(0,1fr)_1rem] items-start gap-2 rounded-chip px-2.5 py-2 text-[13px] outline-none select-none data-[highlighted]:bg-surface-hover data-[state=checked]:bg-surface-subtle"
          >
            <ModeIcon className={cn('mt-0.5 size-4 text-ink-muted', value === 'full' && 'text-danger-text')} aria-hidden="true" />
            <span>
              <span className={cn('block font-semibold', value === 'full' && 'text-danger-text')}>{label}</span>
              <span className="mt-0.5 block text-[12px] leading-relaxed text-ink-secondary">{description}</span>
            </span>
            <Menu.ItemIndicator className="mt-0.5 text-primary-text"><Check className="size-4" aria-hidden="true" /></Menu.ItemIndicator>
          </Menu.RadioItem>
        );
      })}
    </Menu.RadioGroup>
  );
}
