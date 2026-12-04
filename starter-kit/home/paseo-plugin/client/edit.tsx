import type { PluginTheme, RpcInput } from '@getpaseo/plugin';
import { openExternalUrl, useRpc } from '@getpaseo/plugin/client';
import { Loading, Modal, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  commentRpc,
  type Draft,
  draftOf,
  joinNotes,
  localDay,
  PRIORITIES,
  PRIORITY_LABELS,
  rebaseDraft,
  STATUS_LABELS,
  STATUSES,
  type TaskDetail,
  updateRpc,
} from '../shared/tasks';
import { message, useDetail, useReload } from './data';
import { Button, Pill } from './parts';

// Full edit of one task: title, status, due date, priority, notes, links, comments.
// Save sends only the fields that changed, so Home's rich-text notes stay untouched unless the notes
// or links were edited here. Moving a task to another project stays in Home (its API cannot).

const DUE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;

function addDays(day: string, days: number): string {
  const date = new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)) + days);
  return localDay(date);
}

function Label({ text, theme }: { text: string; theme: PluginTheme }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5 }}>{text}</Text>;
}

function inputStyle(theme: PluginTheme, multiline = false) {
  return {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    minHeight: multiline ? 110 : 40,
    textAlignVertical: multiline ? ('top' as const) : ('center' as const),
  };
}

function Form({
  task,
  projectName,
  homeUrl,
  today,
  theme,
  close,
}: {
  task: TaskDetail;
  projectName: string;
  homeUrl: string;
  today: string;
  theme: PluginTheme;
  close(): void;
}) {
  const toast = useToast();
  const reload = useReload();
  const save = useRpc(updateRpc);
  const sendComment = useRpc(commentRpc);
  const [draft, setDraft] = useState(() => draftOf(task));
  const [base, setBase] = useState(task);
  const [newLink, setNewLink] = useState('');
  const [newComment, setNewComment] = useState('');
  const [busy, setBusy] = useState(false);

  // A newer copy from Home (a comment, a reload, a refused save) becomes the base to compare with;
  // your unsaved changes stay.
  useEffect(() => {
    if (task.rev === base.rev) return;
    setDraft(old => rebaseDraft(old, draftOf(base), draftOf(task)));
    setBase(task);
  }, [task]);

  const set = (patch: Partial<Draft>) => setDraft(old => ({ ...old, ...patch }));
  const original = draftOf(base);
  const dueValid = draft.due === '' || DUE_FORMAT.test(draft.due);

  const onSave = async () => {
    if (!draft.title.trim()) return toast.error('A task needs a title.');
    if (!dueValid) return toast.error('Due date must look like 2026-12-31, or be empty.');
    const links = newLink.trim() ? [...draft.links, newLink.trim()] : draft.links;
    const fields: RpcInput<typeof updateRpc> = { id: task.id, rev: base.rev };
    if (draft.title.trim() !== original.title) fields.title = draft.title.trim();
    if (draft.status !== original.status) fields.status = draft.status;
    if (draft.priority !== original.priority) fields.priority = draft.priority;
    if (draft.due !== original.due) fields.due = draft.due || null;
    if (draft.body.trim() !== original.body || links.join('\n') !== original.links.join('\n')) fields.notes = joinNotes(draft.body, links);
    if (Object.keys(fields).length === 2) return close();
    setBusy(true);
    try {
      await save(fields);
      toast.show('Saved to Home', { variant: 'success' });
      void reload();
      close();
    } catch (error) {
      toast.error(message(error));
      void reload();
    } finally {
      setBusy(false);
    }
  };

  const onComment = async () => {
    const text = newComment.trim();
    if (!text) return;
    setBusy(true);
    try {
      await sendComment({ id: task.id, text });
      setNewComment('');
      void reload();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 6 }}>
        <Label text="Title" theme={theme} />
        <TextInput accessibilityLabel="Title" value={draft.title} onChangeText={title => set({ title })} style={inputStyle(theme)} />
      </View>

      <View style={{ gap: 6 }}>
        <Label text="Status" theme={theme} />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {(draft.status === 'suggested' ? ['suggested', ...STATUSES] : STATUSES).map(status => (
            <Pill key={status} label={STATUS_LABELS[status]} selected={draft.status === status} theme={theme} onPress={() => set({ status })} />
          ))}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Label text="Due date" theme={theme} />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <TextInput
            accessibilityLabel="Due date"
            value={draft.due}
            onChangeText={due => set({ due: due.trim() })}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[inputStyle(theme), { width: 130, borderColor: dueValid ? theme.colors.border : theme.colors.statusDanger }]}
          />
          <Pill label="Today" selected={draft.due === today} theme={theme} onPress={() => set({ due: today })} />
          <Pill label="Tomorrow" selected={draft.due === addDays(today, 1)} theme={theme} onPress={() => set({ due: addDays(today, 1) })} />
          <Pill label="Next week" selected={draft.due === addDays(today, 7)} theme={theme} onPress={() => set({ due: addDays(today, 7) })} />
          {draft.due ? <Pill label="No date" theme={theme} onPress={() => set({ due: '' })} /> : null}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Label text="Priority" theme={theme} />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {PRIORITIES.map(priority => (
            <Pill key={priority} label={PRIORITY_LABELS[priority]} selected={draft.priority === priority} theme={theme} onPress={() => set({ priority })} />
          ))}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Label text="Project" theme={theme} />
        <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>
          {projectName} <Text style={{ color: theme.colors.foregroundMuted }}>· move it to another project in Home</Text>
        </Text>
      </View>

      <View style={{ gap: 6 }}>
        <Label text="Notes" theme={theme} />
        <TextInput
          accessibilityLabel="Notes"
          value={draft.body}
          onChangeText={body => set({ body })}
          multiline
          placeholder="Notes"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={inputStyle(theme, true)}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Label text="Links" theme={theme} />
        {draft.links.map((link, index) => (
          <View key={`${index}:${link}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`Open ${link}`}
              style={{ flex: 1 }}
              onPress={() => (/^(https?|paseo):\/\//.test(link) ? void openExternalUrl(link) : undefined)}
            >
              <Text style={{ color: /^(https?|paseo):\/\//.test(link) ? theme.colors.accent : theme.colors.foreground, fontSize: 13 }} numberOfLines={1}>
                {link}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove link ${link}`}
              hitSlop={8}
              onPress={() => set({ links: draft.links.filter((_, at) => at !== index) })}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: '600' }}>Remove</Text>
            </Pressable>
          </View>
        ))}
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <TextInput
            accessibilityLabel="New link"
            value={newLink}
            onChangeText={setNewLink}
            placeholder="Add a link"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            style={[inputStyle(theme), { flex: 1 }]}
          />
          <Button
            label="Add"
            theme={theme}
            disabled={!newLink.trim()}
            onPress={() => {
              set({ links: [...draft.links, newLink.trim()] });
              setNewLink('');
            }}
          />
        </View>
      </View>

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Button label={busy ? 'Saving' : 'Save'} kind="primary" theme={theme} disabled={busy} onPress={() => void onSave()} />
        <Button label="Cancel" theme={theme} onPress={close} />
        <Button label="Open in Home" icon="ExternalLink" theme={theme} onPress={() => void openExternalUrl(`${homeUrl}/#task/${task.id}`)} />
      </View>

      <View style={{ gap: 8, marginTop: 4 }}>
        <Label text={`Comments (${task.comments.length})`} theme={theme} />
        {task.comments.map(comment => (
          <View key={comment.id} style={{ gap: 2, padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface1 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {comment.by} · {new Date(comment.at).toLocaleString()}
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{comment.text}</Text>
          </View>
        ))}
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-end' }}>
          <TextInput
            accessibilityLabel="New comment"
            value={newComment}
            onChangeText={setNewComment}
            multiline
            placeholder="Write a comment"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[inputStyle(theme), { flex: 1 }]}
          />
          <Button label="Send" theme={theme} disabled={busy || !newComment.trim()} onPress={() => void onComment()} />
        </View>
      </View>
    </View>
  );
}

export function EditTask({
  taskId,
  projectName,
  homeUrl,
  today,
  theme,
  close,
}: {
  taskId: string | null;
  projectName: (id: string) => string;
  homeUrl: string;
  today: string;
  theme: PluginTheme;
  close(): void;
}) {
  const detail = useDetail(taskId);
  return (
    <Modal title="Edit task" open={!!taskId} onOpenChange={open => (open ? undefined : close())}>
      <Modal.Content>
        {detail.data ? (
          <Form task={detail.data} projectName={projectName(detail.data.project)} homeUrl={homeUrl} today={today} theme={theme} close={close} />
        ) : detail.error ? (
          <Text style={{ color: theme.colors.statusDanger }}>{message(detail.error)}</Text>
        ) : (
          <Loading />
        )}
      </Modal.Content>
    </Modal>
  );
}
