/* Machine data for Home's Health, Services and Files tabs. Read-only: it reads the catalog file, the
 * nightly pool sizes file and the control room's own status API, and pings each service's loopback
 * health URL. It never runs host commands. */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';

const CACHE_MS = 20_000;
const PING_MS = 2500;
const DAY = 86400;
// A backup job the control room has no schedule for counts as fresh for this long.
const NO_SCHEDULE_FRESH_S = 2 * DAY;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const FOLDER_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?$/;
const OPEN_RE = /^(:\d{2,5}|\/[A-Za-z0-9._~/-]*)$/;

function getJson(url, timeout = PING_MS) {
  return new Promise(res => {
    const req = http.get(url, { timeout, headers: { accept: 'application/json' } }, r => {
      let body = '';
      r.setEncoding('utf8');
      r.on('data', c => {
        body += c;
        if (body.length > 4e6) req.destroy();
      });
      r.on('end', () => {
        try {
          res(r.statusCode === 200 ? { ok: true, data: JSON.parse(body) } : { ok: false, error: `answered ${r.statusCode}` });
        } catch {
          res({ ok: false, error: 'bad answer' });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer')));
    req.on('error', e => res({ ok: false, error: e.message === 'no answer' ? 'no answer' : 'not answering' }));
  });
}

// Up = any 2xx/3xx answer. Only loopback URLs: the catalog can't make Home call out.
function ping(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return Promise.resolve({ up: false, why: 'bad ping URL in the catalog' });
  }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
    return Promise.resolve({ up: false, why: 'ping URL is not loopback' });
  const t0 = Date.now();
  return new Promise(res => {
    const req = http.get(u, { timeout: PING_MS }, r => {
      r.resume();
      const up = r.statusCode >= 200 && r.statusCode < 400;
      res({ up, ms: Date.now() - t0, why: up ? null : `answered ${r.statusCode}` });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => res({ up: false, why: e.message === 'timeout' ? 'no answer in 2.5 s' : 'not answering' }));
  });
}

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/* One catalog entry (a service, or an "others" Map entry). Null = bad id, listed in errors. */
const LAYERS = new Set(['people', 'ways-in', 'agents', 'services', 'machines']);
const STAGES = new Set(['live', 'built', 'planned']);
const TALK_RE = /^(backup:)?[a-z0-9][a-z0-9-]{0,31}$|^[A-Za-z][A-Za-z0-9 +&-]{0,39}$/;
function readEntry(s, kind, errors) {
  if (!s || !ID_RE.test(s.id || '')) {
    errors.push(`${kind} "${s?.id ?? '?'}": bad id`);
    return null;
  }
  if (s.open && !OPEN_RE.test(s.open)) errors.push(`${kind} ${s.id}: bad open "${s.open}"`);
  if (s.layer && !LAYERS.has(s.layer)) errors.push(`${kind} ${s.id}: bad layer "${s.layer}"`);
  if (s.state && !STAGES.has(s.state)) errors.push(`${kind} ${s.id}: bad state "${s.state}"`);
  const check = s.check || {};
  return {
    id: s.id,
    name: str(s.name, 60) || s.id,
    what: str(s.what),
    open: s.open && OPEN_RE.test(s.open) ? s.open : null,
    public: s.public === true,
    howto: str(s.howto),
    project: str(s.project, 40),
    task: str(s.task, 120),
    stage: STAGES.has(s.state) ? s.state : 'live',
    layer: LAYERS.has(s.layer) ? s.layer : 'services',
    group: str(s.group, 40),
    talks: (Array.isArray(s.talks) ? s.talks : []).filter(t => typeof t === 'string' && TALK_RE.test(t)),
    runs: (Array.isArray(s.runs) ? s.runs : []).filter(t => typeof t === 'string' && TALK_RE.test(t)),
    paseo: ID_RE.test(s.paseo || '') ? s.paseo : '',
    ping: str(check.ping, 300),
    jobs: (Array.isArray(check.jobs) ? check.jobs : []).filter(j => ID_RE.test(j) || /^[a-z0-9][a-z0-9-]{0,63}$/.test(j)),
    once: (Array.isArray(check.once) ? check.once : []).filter(j => /^[a-z0-9][a-z0-9-]{0,63}$/.test(j)),
  };
}

/* Parse and check the catalog. Bad entries are dropped and listed, never fatal. */
export function readCatalog(text) {
  const doc = parseYaml(text) || {};
  const errors = [];
  if (doc.schema !== 1) errors.push('schema is not 1');
  const list = (arr, kind) => (Array.isArray(arr) ? arr : []).map(s => readEntry(s, kind, errors)).filter(Boolean);
  const services = list(doc.services, 'service');
  const others = list(doc.others, 'map entry');
  const folders = [];
  for (const f of Array.isArray(doc.folders) ? doc.folders : []) {
    if (!f || !FOLDER_RE.test(f.path || '')) {
      errors.push(`folder "${f?.path ?? '?'}": bad path`);
      continue;
    }
    folders.push({
      path: f.path,
      area: f.path.split('/')[0],
      what: str(f.what),
      writer: str(f.writer, 80),
      service: ID_RE.test(f.service || '') ? f.service : '',
      backup: f.backup === 'not-needed' ? 'not-needed' : 'needed',
      frozen: f.frozen === true,
      howto: str(f.howto),
      project: str(f.project, 40),
    });
  }
  return { services, others, folders, errors };
}

/* "Backed up" = a fresh backup status file for the folder's service (decision backup-badge). A job
   the catalog marks `once` (a backup made once on purpose) stays fresh at any age. */
export function backupState(folder, jobs, now = Date.now()) {
  if (folder.backup === 'not-needed') return { state: 'not-needed', why: 'Rebuilds by itself; no backup needed' };
  if (!folder.service) return { state: 'none', why: 'No backup job is listed for this folder' };
  const mine = jobs.filter(j => j.category === 'backup' && j.service === folder.service && j.state !== 'missing');
  if (!mine.length) return { state: 'none', why: `No backup job reports for ${folder.service}` };
  const fresh = mine.filter(j => {
    if (j.state !== 'ok' || j.result === 'fail') return false;
    if (j.once) return true;
    if (j.stale === false) return true;
    if (j.stale === true) return false;
    return j.finished_at && (now - Date.parse(j.finished_at)) / 1000 < NO_SCHEDULE_FRESH_S;
  });
  if (fresh.length) {
    const newest = fresh
      .map(j => j.finished_at)
      .sort()
      .pop();
    const one = fresh.every(j => j.once);
    return { state: 'ok', why: `${one ? 'One-time backup' : 'Last backup'} ${newest}`, at: newest, once: one };
  }
  if (mine.some(j => j.result === 'fail')) return { state: 'none', why: 'The last backup failed' };
  return { state: 'none', why: 'The last backup is too old' };
}

export class Machine {
  constructor({ catalogFile, sizesFile, controlRoomUrl, log }) {
    Object.assign(this, { catalogFile, sizesFile, controlRoomUrl: controlRoomUrl.replace(/\/$/, ''), log });
    this.cache = null;
    this.inflight = null;
  }

  async payload() {
    if (this.cache && Date.now() - this.cache.t < CACHE_MS) return this.cache.data;
    this.inflight ||= this.build()
      .then(data => {
        this.cache = { t: Date.now(), data };
        return data;
      })
      .finally(() => (this.inflight = null));
    return this.inflight;
  }

  async build() {
    const now = Date.now();
    const [catalog, sizes, status, pool] = await Promise.all([
      this.readCatalog(),
      this.readSizes(),
      getJson(`${this.controlRoomUrl}/api/machine/status`),
      getJson(`${this.controlRoomUrl}/api/machine/pool`, 8000),
    ]);
    // Backup jobs the catalog marks `once` (made once on purpose) never turn "too old".
    const once = new Set([...catalog.services, ...catalog.others].flatMap(s => s.once));
    const jobs = (status.ok && Array.isArray(status.data.jobs) ? status.data.jobs.filter(j => j.state !== 'missing') : []).map(j =>
      once.has(j.job) ? { ...j, once: true } : j,
    );
    const byJob = new Map(jobs.map(j => [j.job, j]));

    // One ping per URL: several Map entries share their gateway's health URL.
    const all = [...catalog.services, ...catalog.others];
    const urls = [...new Set(all.filter(s => s.ping && s.stage === 'live').map(s => s.ping))];
    const pinged = new Map(await Promise.all(urls.map(async u => [u, await ping(u)])));
    const withState = s => {
      const p = s.stage === 'live' && s.ping ? pinged.get(s.ping) : null;
      const js = s.jobs.map(n => byJob.get(n)).filter(Boolean);
      const badJob = js.find(j => j.result === 'fail' || j.stale === true || j.state === 'invalid');
      const warnJob = js.find(j => j.result === 'warn');
      let state, why;
      if (s.stage === 'planned') [state, why] = ['planned', 'Decided, not built yet'];
      else if (s.stage === 'built') [state, why] = ['built', 'Built, not switched on'];
      else if (p && !p.up) [state, why] = ['down', p.why];
      else if (badJob) [state, why] = ['warn', `${badJob.label}: ${badJob.stale ? 'late' : badJob.summary || 'failed'}`];
      else if (warnJob) [state, why] = ['warn', `${warnJob.label}: ${warnJob.summary || 'warning'}`];
      else if (p || js.length) [state, why] = ['up', p ? `Answered in ${p.ms} ms` : 'Its jobs report OK'];
      else [state, why] = ['unknown', 'Nothing to check'];
      return {
        ...s,
        ping: undefined,
        state,
        why,
        jobs: js.map(j => ({ job: j.job, label: j.label, result: j.result, stale: j.stale, summary: j.summary, finished_at: j.finished_at })),
      };
    };
    const services = catalog.services.map(withState);
    const others = catalog.others.map(withState);

    const sizeOf = sizes.ok ? sizes.data.folders || {} : {};
    const listed = new Set(catalog.folders.map(f => f.path));
    const folders = catalog.folders.map(f => {
      const z = sizeOf[f.path] || {};
      return {
        ...f,
        backup: backupState(f, jobs, now),
        bytes: Number.isFinite(z.bytes) ? z.bytes : null,
        files: Number.isFinite(z.files) ? z.files : null,
        last_change: z.last_change || null,
        measured_at: z.measured_at || null,
        size_error: z.error || null,
      };
    });
    const unlisted = sizes.ok ? (sizes.data.unlisted || []).filter(p => typeof p === 'string' && !listed.has(p)) : [];
    const unlistedServices = sizes.ok ? (sizes.data.unlisted_compose || []).filter(p => typeof p === 'string') : [];
    // One line per service that writes backup status files (the Map's "Backups" boxes): the same
    // freshness rule as a folder's "Backed up".
    const backups = [...new Set(jobs.filter(j => j.category === 'backup' && j.service).map(j => j.service))].sort().map(service => {
      const mine = jobs.filter(j => j.category === 'backup' && j.service === service);
      const failed = mine.some(j => j.result === 'fail' || j.state === 'invalid');
      const newest = mine
        .map(j => j.finished_at)
        .filter(Boolean)
        .sort()
        .pop();
      return { service, jobs: mine.length, failed, newest: newest || null, ...backupState({ service }, jobs, now) };
    });

    const disks = pool.ok && Array.isArray(pool.data.disks) ? pool.data.disks : [];
    const problems = [];
    if (!status.ok) problems.push({ level: 'red', text: `Control room is ${status.error}`, route: 'health' });
    for (const j of jobs) {
      if (j.state === 'invalid') problems.push({ level: 'red', text: `${j.label}: bad status file`, route: 'health' });
      else if (j.result === 'fail') problems.push({ level: 'red', text: `${j.label} failed`, route: 'health' });
      else if (j.stale) problems.push({ level: 'amber', text: `${j.label} is late`, route: 'health' });
      else if (j.result === 'warn') problems.push({ level: 'amber', text: `${j.label}: ${j.summary || 'warning'}`, route: 'health' });
    }
    for (const d of disks) if (d.state !== 'mounted') problems.push({ level: 'red', text: `Disk ${d.name} is ${d.state}`, route: 'health' });
    for (const s of services) if (s.state === 'down') problems.push({ level: 'red', text: `${s.name} is down`, route: 'services' });

    return {
      now: new Date(now).toISOString(),
      controlRoom: { ok: status.ok, error: status.ok ? null : status.error },
      catalog: { ok: catalog.ok, errors: catalog.errors },
      sizes: { ok: sizes.ok, measured_at: sizes.ok ? sizes.data.measured_at || null : null, error: sizes.ok ? null : sizes.error },
      jobs: jobs.map(j => ({
        job: j.job,
        label: j.label,
        service: j.service,
        category: j.category,
        schedule: j.schedule,
        result: j.result,
        state: j.state,
        stale: j.stale,
        summary: j.summary,
        finished_at: j.finished_at,
        error: j.error,
      })),
      disks: disks.map(d => ({ name: d.name, kind: d.kind, state: d.state, used: d.used_bytes, total: d.total_bytes, free: d.free_bytes })),
      services,
      others,
      folders,
      backups,
      unlisted,
      unlistedServices,
      problems,
    };
  }

  async readCatalog() {
    if (!this.catalogFile) return { ok: false, errors: ['TB_CATALOG is not set'], services: [], others: [], folders: [] };
    try {
      const c = readCatalog(await readFile(this.catalogFile, 'utf8'));
      return { ok: true, ...c };
    } catch (e) {
      this.log('catalog:', e.message);
      return {
        ok: false,
        errors: [e.code === 'ENOENT' ? 'catalog file not found' : `catalog unreadable: ${e.message.split('\n')[0]}`],
        services: [],
        others: [],
        folders: [],
      };
    }
  }

  async readSizes() {
    if (!this.sizesFile) return { ok: false, error: 'TB_POOL_SIZES is not set' };
    try {
      return { ok: true, data: JSON.parse(await readFile(this.sizesFile, 'utf8')) };
    } catch (e) {
      return { ok: false, error: e.code === 'ENOENT' ? 'not measured yet' : 'sizes file unreadable' };
    }
  }
}
