import type { PluginTheme } from '@getpaseo/plugin';
import { openExternalUrl, type PluginScreenProps, useRpc } from '@getpaseo/plugin/client';
import { Loading, ScrollView, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { addRpc, attentionCount, buildView, dismissRpc, type Project, setStatusRpc, type Task } from '../shared/tasks';
import { message, usePatchSnapshot, useReload, useSnapshot, useToday } from './data';
import { EditTask } from './edit';
import { Button, Pill, Section, SuggestedCard, TaskRow } from './parts';

// The Tasks screen: a row of Home projects; All shows Today (late in red,
// due today, suggested cards) and then every project's other tasks; one project shows only its own.

// One row of project pills. Phone width: one line that scrolls sideways. Wider: the pills wrap,
// since a mouse has no sideways swipe and the end of the row would stay hidden.
function ProjectPills({
  projects,
  filter,
  theme,
  onPick,
}: {
  projects: Project[];
  filter: string | null;
  theme: PluginTheme;
  onPick(id: string | null): void;
}) {
  const [wide, setWide] = useState(false);
  const pills = [
    <Pill key="all" label="All" selected={!filter} theme={theme} onPress={() => onPick(null)} />,
    ...projects.map(project => (
      <Pill key={project.id} label={project.name} selected={filter === project.id} theme={theme} onPress={() => onPick(project.id)} />
    )),
  ];
  return (
    <View onLayout={event => setWide(event.nativeEvent.layout.width >= 560)}>
      {wide ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingVertical: 2 }}>{pills}</View>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingVertical: 2 }}>
          {pills}
        </ScrollView>
      )}
    </View>
  );
}

function QuickAdd({ projects, target, theme, onAdded }: { projects: Project[]; target: string; theme: PluginTheme; onAdded(task: Task): void }) {
  const add = useRpc(addRpc);
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [project, setProject] = useState(target);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setProject(target), [target]);
  const name = projects.find(item => item.id === project)?.name ?? project;

  const submit = async () => {
    const text = title.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      const task = await add({ project, title: text });
      setTitle('');
      onAdded(task);
      toast.show(`Added to ${name}`, { variant: 'success' });
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 8, marginTop: 14 }}>
      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
        <TextInput
          accessibilityLabel="New task"
          value={title}
          onChangeText={setTitle}
          onSubmitEditing={() => void submit()}
          returnKeyType="done"
          placeholder={`Add a task to ${name}`}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            flex: 1,
            minHeight: 40,
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            fontSize: 14,
          }}
        />
        <Button label="Add" kind="primary" theme={theme} disabled={busy || !title.trim()} onPress={() => void submit()} />
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={`Add to project ${name}, change`} onPress={() => setPicking(!picking)} hitSlop={6}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Goes to <Text style={{ color: theme.colors.accent, fontWeight: '600' }}>{name}</Text> · {picking ? 'close' : 'change'}
        </Text>
      </Pressable>
      {picking ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {projects.map(item => (
            <Pill
              key={item.id}
              label={item.name}
              selected={item.id === project}
              theme={theme}
              onPress={() => {
                setProject(item.id);
                setPicking(false);
              }}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function TasksScreen({ theme, layout, params }: PluginScreenProps) {
  const snapshot = useSnapshot();
  const today = useToday();
  const toast = useToast();
  const reload = useReload();
  const patch = usePatchSnapshot();
  const setStatus = useRpc(setStatusRpc);
  const dismiss = useRpc(dismissRpc);
  const [filter, setFilter] = useState<string | null>(params.project || null);
  const [editing, setEditing] = useState<string | null>(null);

  // `/tasks` from a chat reopens this screen with that chat's project.
  useEffect(() => setFilter(params.project || null), [params.project]);

  const pad = layout.compact ? 16 : 24;
  if (!snapshot.data) {
    return (
      <View style={{ flex: 1, padding: pad, backgroundColor: theme.colors.surface0 }}>
        {snapshot.error ? (
          <View style={{ gap: 12 }}>
            <Text style={{ color: theme.colors.statusDanger, fontSize: 14 }}>{message(snapshot.error)}</Text>
            <Button label="Try again" theme={theme} onPress={() => void snapshot.refetch()} />
          </View>
        ) : (
          <Loading />
        )}
      </View>
    );
  }

  const { projects, tasks, homeUrl } = snapshot.data;
  const live = projects.filter(project => !project.archived);
  const projectName = (id: string) => projects.find(project => project.id === id)?.name ?? id;
  const view = buildView(projects, tasks, today, filter);
  const counts = attentionCount(tasks, today);

  /** Takes the task off the list at once, then asks Home; a refusal puts it back. */
  const act = async (task: Task, run: () => Promise<unknown>, done: string) => {
    patch(list => list.filter(item => item.id !== task.id));
    try {
      await run();
      toast.show(done, { variant: 'success' });
    } catch (error) {
      toast.error(message(error));
    } finally {
      void reload();
    }
  };
  const tick = (task: Task) => void act(task, () => setStatus({ id: task.id, status: 'done' }), `Done: ${task.title}`);
  const accept = (task: Task) => {
    patch(list => list.map(item => (item.id === task.id ? { ...item, status: 'todo' } : item)));
    setStatus({ id: task.id, status: 'todo' })
      .then(() => toast.show(`Added: ${task.title}`, { variant: 'success' }))
      .catch((error: unknown) => toast.error(message(error)))
      .finally(() => void reload());
  };
  const drop = (task: Task) => void act(task, () => dismiss({ id: task.id }), `Dismissed: ${task.title}`);

  const row = (task: Task, withProject: boolean) => (
    <TaskRow
      key={task.id}
      task={task}
      today={today}
      projectName={withProject ? projectName(task.project) : undefined}
      theme={theme}
      onTick={() => tick(task)}
      onOpen={() => setEditing(task.id)}
    />
  );
  const card = (task: Task, withProject: boolean) => (
    <SuggestedCard
      key={task.id}
      task={task}
      projectName={withProject ? projectName(task.project) : undefined}
      theme={theme}
      onAdd={() => accept(task)}
      onDismiss={() => drop(task)}
      onOpen={() => setEditing(task.id)}
    />
  );

  const empty =
    !view.late.length && !view.dueToday.length && !view.suggested.length && !view.groups.some(group => group.tasks.length || group.suggested.length);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: pad, paddingBottom: 48, maxWidth: 760, width: '100%', alignSelf: 'center' }}>
        <ProjectPills projects={live} filter={filter} theme={theme} onPick={setFilter} />

        <QuickAdd projects={live} target={filter ?? live[0]?.id ?? 'personal'} theme={theme} onAdded={() => void reload()} />

        {!filter ? (
          <Section title="Today" count={counts.late + counts.today} theme={theme}>
            {!view.late.length && !view.dueToday.length ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Nothing late or due today.</Text>
            ) : null}
            {view.late.length ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: '600', marginTop: 4 }}>Late · {view.late.length}</Text>
            ) : null}
            {view.late.map(task => row(task, true))}
            {view.dueToday.length ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: '600', marginTop: 4 }}>Due today · {view.dueToday.length}</Text>
            ) : null}
            {view.dueToday.map(task => row(task, true))}
            {view.suggested.length ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: '600', marginTop: 4 }}>Suggested · {view.suggested.length}</Text>
            ) : null}
            {view.suggested.map(task => card(task, true))}
          </Section>
        ) : null}

        {view.groups.map(group => (
          <Section key={group.project.id} title={group.project.name} count={group.tasks.length} theme={theme}>
            {group.suggested.map(task => card(task, false))}
            {group.tasks.map(task => row(task, false))}
            {!group.tasks.length && !group.suggested.length ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>Nothing late, to do or doing.</Text>
            ) : null}
            {group.backlog ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`${group.backlog} in backlog, open in Home`}
                onPress={() => void openExternalUrl(homeUrl)}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {group.backlog} in backlog · <Text style={{ color: theme.colors.accent }}>Open in Home</Text>
                </Text>
              </Pressable>
            ) : null}
          </Section>
        ))}

        {empty && !filter ? <Text style={{ color: theme.colors.foregroundMuted, marginTop: 20 }}>No open tasks.</Text> : null}

        <View style={{ flexDirection: 'row', gap: 8, marginTop: 28, flexWrap: 'wrap' }}>
          <Button label="Open in Home" icon="ExternalLink" theme={theme} onPress={() => void openExternalUrl(homeUrl)} />
          <Button
            label={snapshot.isFetching ? 'Refreshing' : 'Refresh'}
            icon="RefreshCw"
            theme={theme}
            disabled={snapshot.isFetching}
            onPress={() => void reload()}
          />
        </View>
      </ScrollView>

      <EditTask
        taskId={editing}
        projectName={projectName}
        homeUrl={homeUrl}
        today={today}
        theme={theme}
        close={() => {
          setEditing(null);
          void reload();
        }}
      />
    </View>
  );
}
