import type { PluginServerContext } from '@getpaseo/plugin/server';
import * as home from './server/home';
import { type MorningNote, startMorning } from './server/morning';
import { addRpc, commentRpc, detailRpc, dismissRpc, setStatusRpc, snapshotRpc, updateRpc } from './shared/tasks';

interface Notifications {
  send(note: MorningNote): Promise<unknown>;
}

/** `server.notifications` exists on Paseo 0.18 and the fork; the 0.17.5 SDK types do not declare it. */
function hasNotifications(server: object): server is { notifications: Notifications } {
  if (!('notifications' in server)) return false;
  const notifications = server.notifications;
  return typeof notifications === 'object' && notifications !== null && 'send' in notifications && typeof notifications.send === 'function';
}

export default function contribute(server: PluginServerContext) {
  server.handle(snapshotRpc, home.snapshot);
  server.handle(detailRpc, home.detail);
  server.handle(updateRpc, home.update);
  server.handle(setStatusRpc, home.setStatus);
  server.handle(addRpc, home.add);
  server.handle(dismissRpc, home.dismiss);
  server.handle(commentRpc, home.comment);

  if (!hasNotifications(server)) {
    console.warn('[tasks] this Paseo cannot send plugin notifications; no 08:00 message');
    return () => {};
  }
  const { notifications } = server;
  return startMorning(note => notifications.send(note));
}
