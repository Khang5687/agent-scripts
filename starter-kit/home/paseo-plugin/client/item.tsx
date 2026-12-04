import type { AgentRef, PluginAgentCommandContext, PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { useAgent } from '@getpaseo/plugin/client';
import { SidebarRow, type SidebarRowProps } from '@getpaseo/plugin/client/ui';
import type { ComponentType } from 'react';
import { attentionCount, matchProject, snapshotRpc } from '../shared/tasks';
import { useSnapshot, useToday } from './data';

// Fork apps with the project rail plugin slots (Paseo fork PR "plugin slots") pass the open chat as
// `active` and draw `badge` on the row, also on the phone's round icon button. The published SDK
// types have neither yet, so they are typed here; older apps ignore both.
type Badge = { count?: number; tone: 'attention' | 'warning' };
type TasksItemProps = PluginSidebarItemProps & { active?: { agent: AgentRef | null } };
const BadgedSidebarRow = SidebarRow as ComponentType<SidebarRowProps & { badge?: Badge | null }>;

/**
 * The "Tasks" row at the top of the sidebar, with the late + due-today count (red when any is late).
 * With a chat open, it opens Tasks on that chat's Home project, like `/tasks`.
 */
export function TasksItem({ active, currentScreen, openScreen }: TasksItemProps) {
  const snapshot = useSnapshot();
  const today = useToday();
  const chat = useAgent(active?.agent ?? '');
  const { late, today: dueToday } = snapshot.data ? attentionCount(snapshot.data.tasks, today) : { late: 0, today: 0 };
  const total = late + dueToday;
  const project =
    chat && snapshot.data
      ? matchProject(snapshot.data.projects, { label: chat.labels.project, hostId: chat.hostId, cwd: chat.cwd })
      : null;
  return (
    <BadgedSidebarRow
      icon="ListChecks"
      label="Tasks"
      active={currentScreen?.screenId === 'tasks'}
      badge={total ? { count: total, tone: late ? 'attention' : 'warning' } : null}
      onPress={() => openScreen({ screenId: 'tasks', params: project ? { project } : {} })}
    />
  );
}

/** `/tasks` in a chat and the Command Center item: Tasks on that chat's Home project, else All. */
export async function openForChat({ rpc, openScreen, agent }: PluginAgentCommandContext): Promise<void> {
  let project: string | null = null;
  try {
    const { projects } = await rpc(snapshotRpc, {});
    project = matchProject(projects, { label: agent.labels.project, hostId: agent.hostId, cwd: agent.cwd });
  } catch {
    // Home unreachable: the screen opens on All and shows the error itself.
  }
  openScreen({ screenId: 'tasks', params: project ? { project } : {} });
}
