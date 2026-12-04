import type { PluginHostProps, PluginOpenScreenInput } from '@getpaseo/plugin/client';
import { SidebarRow } from '@getpaseo/plugin/client/ui';
import type { ComponentType } from 'react';
import { Text, View } from 'react-native';
import { attentionCount } from '../shared/tasks';
import { useSnapshot, useToday } from './data';

/**
 * Paseo's Needs you item (fork app, `client.addNeedsYouItem`). The published plugin types predate
 * it, so the shape lives here; apps without it skip the call.
 */
export interface NeedsYouItemProps extends PluginHostProps {
  count: number;
  openScreen(input: PluginOpenScreenInput): void;
}

export interface NeedsYouItem {
  id: string;
  title: string;
  icon: string;
  useCount: (props: PluginHostProps) => number;
  Component: ComponentType<NeedsYouItemProps>;
}

/** Late plus due-today tasks: the same number as the sidebar's Tasks badge. */
export function useTasksNeedsYouCount(): number {
  const snapshot = useSnapshot();
  const today = useToday();
  if (!snapshot.data) return 0;
  const { late, today: dueToday } = attentionCount(snapshot.data.tasks, today);
  return late + dueToday;
}

/** The Tasks row on the Needs you page; opens Tasks. */
function TasksNeedsYouRow({ count, theme, openScreen }: NeedsYouItemProps) {
  const snapshot = useSnapshot();
  const today = useToday();
  const late = snapshot.data ? attentionCount(snapshot.data.tasks, today).late : 0;
  const label = late ? `${late} late, ${count - late} due today` : `${count} due today`;
  return (
    <SidebarRow
      icon="ListChecks"
      label={`Tasks · ${label}`}
      trailing={
        <View
          style={{
            minWidth: 20,
            height: 20,
            paddingHorizontal: 6,
            borderRadius: 10,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: late ? theme.colors.statusDanger : theme.colors.statusWarning,
          }}
        >
          <Text style={{ color: '#ffffff', fontSize: 11, fontWeight: '700' }}>{count}</Text>
        </View>
      }
      onPress={() => openScreen({ screenId: 'tasks' })}
    />
  );
}

export const tasksNeedsYouItem: NeedsYouItem = {
  id: 'tasks',
  title: 'Tasks',
  icon: 'ListChecks',
  useCount: useTasksNeedsYouCount,
  Component: TasksNeedsYouRow,
};
