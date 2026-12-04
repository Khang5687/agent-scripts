import type { PluginTheme } from '@getpaseo/plugin';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { dueLabel, dueState, PRIORITY_LABELS, STATUS_LABELS, type Task } from '../shared/tasks';

// Small pieces the Tasks screen and the edit sheet share. Every control has a visible touch target
// (no hover-only actions), so the phone gets the same actions as the Mac.

export function Pill({
  label,
  selected,
  onPress,
  theme,
  tone,
  accessibilityLabel,
}: {
  label: string;
  selected?: boolean;
  onPress(): void;
  theme: PluginTheme;
  tone?: 'accent' | 'danger';
  accessibilityLabel?: string;
}) {
  const fill = selected ? (tone === 'danger' ? theme.colors.statusDanger : theme.colors.accent) : theme.colors.surface1;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: !!selected }}
      onPress={onPress}
      hitSlop={4}
      style={{
        paddingHorizontal: 12,
        minHeight: 32,
        justifyContent: 'center',
        borderRadius: 16,
        backgroundColor: fill,
        borderWidth: 1,
        borderColor: selected ? fill : theme.colors.border,
      }}
    >
      <Text style={{ color: selected ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 13, fontWeight: selected ? '600' : '400' }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function Button({
  label,
  onPress,
  theme,
  kind = 'plain',
  disabled,
  icon,
}: {
  label: string;
  onPress(): void;
  theme: PluginTheme;
  kind?: 'primary' | 'plain' | 'danger';
  disabled?: boolean;
  icon?: string;
}) {
  const fill = kind === 'primary' ? theme.colors.accent : theme.colors.surface1;
  const ink = kind === 'primary' ? theme.colors.accentForeground : kind === 'danger' ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 14,
        minHeight: 36,
        borderRadius: 8,
        backgroundColor: fill,
        borderWidth: kind === 'primary' ? 0 : 1,
        borderColor: theme.colors.border,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={15} color={ink} /> : null}
      <Text style={{ color: ink, fontSize: 14, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  );
}

export function Section({ title, count, theme, tone, children }: { title: string; count?: number; theme: PluginTheme; tone?: 'danger'; children: ReactNode }) {
  return (
    <View style={{ marginTop: 20, gap: 6 }}>
      <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
        <Text style={{ color: tone === 'danger' ? theme.colors.statusDanger : theme.colors.foreground, fontSize: 15, fontWeight: '700' }}>{title}</Text>
        {count !== undefined ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{count}</Text> : null}
      </View>
      {children}
    </View>
  );
}

/** One task: a tick circle that marks it done, and the rest of the row opens the edit sheet. */
export function TaskRow({
  task,
  today,
  projectName,
  theme,
  onTick,
  onOpen,
}: {
  task: Task;
  today: string;
  /** Shown in mixed lists (Today), left out under a project heading. */
  projectName?: string;
  theme: PluginTheme;
  onTick(): void;
  onOpen(): void;
}) {
  const state = dueState(task, today);
  // Late and due-today dates stand apart in colour; a later date is plain text like the rest.
  const meta = [
    task.due && !state ? `Due ${dueLabel(task.due, today)}` : null,
    projectName,
    STATUS_LABELS[task.status] ?? task.status,
    task.priority !== 'none' ? (PRIORITY_LABELS[task.priority] ?? task.priority) : null,
  ].filter(Boolean);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 12,
        minHeight: 48,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: state === 'late' ? theme.colors.statusDanger : theme.colors.border,
      }}
    >
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={`Mark ${task.title} done`}
        accessibilityState={{ checked: false }}
        hitSlop={10}
        onPress={onTick}
      >
        <View style={{ width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: theme.colors.foregroundMuted }} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`Edit ${task.title}`} onPress={onOpen} style={{ flex: 1, paddingVertical: 8, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14 }} numberOfLines={2}>
          {task.title}
        </Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {task.due && state ? (
            <Text style={{ color: state === 'late' ? theme.colors.statusDanger : theme.colors.statusWarning, fontSize: 12, fontWeight: '600' }}>
              {state === 'late' ? dueLabel(task.due, today) : `Due ${dueLabel(task.due, today)}`}
            </Text>
          ) : null}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{meta.join(' · ')}</Text>
        </View>
      </Pressable>
    </View>
  );
}

/** A card an agent proposed: Add makes it a To do, Dismiss deletes it (as on Home). */
export function SuggestedCard({
  task,
  projectName,
  theme,
  onAdd,
  onDismiss,
  onOpen,
}: {
  task: Task;
  projectName?: string;
  theme: PluginTheme;
  onAdd(): void;
  onDismiss(): void;
  onOpen(): void;
}) {
  return (
    <View
      style={{
        padding: 12,
        gap: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderStyle: 'dashed',
        borderColor: theme.colors.accent,
      }}
    >
      <Pressable accessibilityRole="button" accessibilityLabel={`Open ${task.title}`} onPress={onOpen} style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{task.title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{[projectName, 'Suggested'].filter(Boolean).join(' · ')}</Text>
      </Pressable>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button label="Add" kind="primary" icon="Plus" theme={theme} onPress={onAdd} />
        <Button label="Dismiss" theme={theme} onPress={onDismiss} />
      </View>
    </View>
  );
}
