import type { PluginClientContext } from '@getpaseo/plugin/client';
import { openForChat, TasksItem } from './client/item';
import { type NeedsYouItem, tasksNeedsYouItem } from './client/needs-you';
import { TasksScreen } from './client/screen';

type NeedsYouClient = PluginClientContext & { addNeedsYouItem(item: NeedsYouItem): () => void };

/** The fork app's Needs you counts late and due-today tasks; older apps have no such call. */
function hasNeedsYou(client: PluginClientContext): client is NeedsYouClient {
  return 'addNeedsYouItem' in client && typeof client.addNeedsYouItem === 'function';
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addScreen({ id: 'tasks', title: 'Tasks', Component: TasksScreen }),
    client.addSidebarHeaderItem({ id: 'tasks', title: 'Tasks', Component: TasksItem }),
    client.addSlashCommand({
      name: 'tasks',
      description: "Open Home's tasks for this chat's project",
      argumentHint: '',
      context: 'agent',
      onSubmit: openForChat,
    }),
    client.addCommandCenterItem({
      id: 'tasks-for-chat',
      title: "Tasks for this chat's project",
      icon: 'ListChecks',
      keywords: ['home', 'todo', 'board'],
      context: 'agent',
      onSelect: openForChat,
    }),
  ];
  if (hasNeedsYou(client)) removers.push(client.addNeedsYouItem(tasksNeedsYouItem));
  return () => {
    for (const remove of removers) remove();
  };
}
