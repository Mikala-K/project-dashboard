// Project Dashboard front end. Data comes from the n8n webhooks; the Google Sheet is the database.
// In the sheet and webhooks a task is stored as a "ticket" row; on the page everything is called a task.
const API = 'https://n8n.wippdata.com/webhook/wipp-dashboard';
const CLOSED = ['Done', 'Canceled'];
const LIVE = ['Active', 'Maintenance', 'Ramping up'];
const STATUS_ORDER = ['Active', 'Maintenance', 'Ramping up', 'On hold', 'Prospect', 'Done', 'Canceled'];
// Non-billable = project work that isn't billed (like client meetings); Internal = WIPP admin, setup, check-ins
const TIME_TYPES = ['Billable', 'Non-billable', 'Internal', 'Upside', 'Personal'];
const PROJECT_STATUSES = ['Prospect', 'Ramping up', 'Active', 'On hold', 'Maintenance', 'Done', 'Canceled'];
const TASK_STATUSES = ['Open', 'In progress', 'Blocked', 'Backlog'];
const PRIORITY_RANK = { High: 0, Medium: 1, Low: 2 };
const TASK_STATUS_RANK = { 'In progress': 0, Open: 1, Blocked: 2, Backlog: 3 };
const UP_NEXT_COUNT = 5;
const REPEATS = ['Weekly', 'Every 2 weeks', 'Monthly'];
const FULL_TIME_START = '2027-01-11';
const DEFAULT_FROZEN = 15;
// Nathan's 40-hour framework: paid work 25 to 30, upside software 5 to 10, personal projects 5 to 10
// Framework buckets with default percent ranges of the weekly target
const FRAMEWORK = [
  ['Paid work', ['Billable', 'Non-billable', 'Internal'], 65, 75, 'Billable, Non-billable and Internal (client work, client meetings, admin, check-ins)'],
  ['Upside', ['Upside'], 10, 25, 'Internal tools that could earn revenue, like SPRK'],
  ['Personal', ['Personal'], 10, 25, 'Personal projects, like this dashboard'],
];
// Default work windows per weekday (0 = Sunday). order: 1 fills first, 2 next, 3 last, 0 = blocked (nothing planned).
// main is the planned window; extra (like evenings) only takes bumped work. flexible lets Generate stretch main by up to an hour each side.
const DEFAULT_WINDOWS = [
  { main: ['11:00', '18:00'], extra: ['', ''], order: 1, flexible: true },
  ...[1, 2, 3, 4, 5].map(() => ({ main: ['10:00', '13:00'], extra: ['20:00', '22:00'], order: 1, flexible: false })),
  { main: ['11:00', '18:00'], extra: ['', ''], order: 3, flexible: false },
];
const KEY_STORE = 'pd_key';

const $ = (id) => document.getElementById(id);
const state = {
  data: null, client: 'all', showClosed: false, ticketing: false,
  openCards: new Set(), openTasks: new Set(), openNotes: new Set(),
  sort: { key: 'priority', dir: 1 }, filter: { project: '', assignee: '', category: '' }, logProject: '',
  // Desktop layout: split (both), next (Up next wide), projects (Up next tucked away)
  layout: 'split', projLayout: 'projects', lastView: 'home', nextFolded: false,
  week: '',
  dismissed: new Set(), seenNotifs: new Set(), notifsPrimed: false, loadedAt: 0,
};

// ---------- key handling ----------
function storedKey() { try { return localStorage.getItem(KEY_STORE) || ''; } catch (e) { return ''; } }
function saveKey(k) { try { localStorage.setItem(KEY_STORE, k); } catch (e) { /* private mode: key stays in the URL */ } }
function currentKey() {
  const fromUrl = new URLSearchParams(location.search).get('key');
  if (fromUrl) { saveKey(fromUrl); return fromUrl; }
  return storedKey();
}

// ---------- helpers ----------
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.setAttribute('style', v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}
const split = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const status = (msg) => { $('status-line').textContent = msg || ''; };
const plural = (n, word) => `${n} ${n === 1 ? word : (/[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ie` : word)}${n === 1 ? '' : 's'}`;
const idNum = (id) => Number(String(id || '').replace(/\D/g, '')) || 0;
const statusRank = (s) => { const i = STATUS_ORDER.indexOf(s); return i < 0 ? 99 : i; };
const toIso = (v) => {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : '';
};

// Sends JSON. If the browser blocks it (cross-site check), retries as plain text, which n8n still reads as JSON text.
async function post(path, payload) {
  const body = JSON.stringify({ key: currentKey(), ...payload });
  const send = (type) => fetch(`${API}/${path}`, { method: 'POST', headers: { 'Content-Type': type }, body });
  let res;
  try { res = await send('application/json'); } catch (e) { res = await send('text/plain;charset=UTF-8'); }
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.ok) throw new Error(out.error || `Server answered ${res.status}`);
  return out;
}

// ---------- data lookups ----------
const projectOf = (id) => state.data.projects.find((x) => x.project_id === id);
// A Log entry's project can also be a client code (an umbrella client meeting that isn't tied to one project)
const clientById = (id) => state.data.clients.find((c) => c.client === id);
const projectName = (id) => (projectOf(id) || {}).display_name || (clientById(id) ? `${clientById(id).client} (no project)` : id);
const clientOf = (p) => state.data.clients.find((c) => c.client === (p || {}).client) || {};
const isSecondary = (p) => clientOf(p).relationship === 'Internal';
// Education: projects under a client with the Education relationship (WGU). Its time sits apart from work hours
const isEdu = (p) => clientOf(p).relationship === 'Education';
const isEduTicket = (t) => !!t && isEdu(projectOf(t.project) || {});
const isEduLog = (l) => isEdu(projectOf(l.project) || (clientById(l.project) ? { client: l.project } : {}));
// What education time is called on the page (Log, game plan, close-out). One word to change if it becomes "Learning"
const STUDY_LABEL = 'Study';
// Preferences icon by This week (s61): sliders, sized to match the month view's calendar icon
const PREF_ICON = () => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'pref-svg');
  svg.innerHTML = '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/></g>';
  return svg;
};
// A study session: everything logged in it belongs to an education project. Study and work sessions never mix
function isStudySession(s) {
  const rows = state.data.log.filter((l) => l.session_id === s.session_id && !['Calendar', 'Removed'].includes(l.source));
  return rows.length > 0 && rows.every(isEduLog);
}
// Work only: hides education on the Dashboard and Planning tabs, remembered in this browser
function workOnly() {
  if (state.workOnly === undefined) { try { state.workOnly = localStorage.getItem('pd_work_only') === 'yes'; } catch (e) { state.workOnly = false; } }
  return state.workOnly;
}
const eduHidden = (t) => workOnly() && isEduTicket(t);
function workOnlyToggle() {
  return el('label', { class: 'switch work-only', title: 'Hide school and other education items' },
    el('input', { type: 'checkbox', checked: workOnly() || null, onchange: (e) => {
      state.workOnly = e.target.checked;
      try { localStorage.setItem('pd_work_only', state.workOnly ? 'yes' : 'no'); } catch (ex) { /* ignore */ }
      render();
    } }), 'Work only');
}
const openIds = () => new Set(state.data.tickets.map((t) => t.ticket_id));
const subtasksOf = (t) => state.data.tickets.filter((k) => k.parent_ticket === t.ticket_id);
const isTopLevel = (t, ids = openIds()) => !t.parent_ticket || !ids.has(t.parent_ticket);
const parseLinks = (text) => String(text || '').split('\n').map((line) => {
  const i = line.indexOf('|');
  const name = (i < 0 ? '' : line.slice(0, i)).trim();
  const url = (i < 0 ? line : line.slice(i + 1)).trim();
  return { name: name || url, url };
}).filter((l) => /^https?:\/\//.test(l.url));
const tasksOfProject = (id) => state.data.tickets.filter((t) => t.project === id);
const hoursLogged = (id) => Math.round(state.data.log.filter((l) => l.project === id).reduce((s, l) => s + (Number(l.actual_hours) || 0), 0) * 100) / 100;
function hoursText(p) {
  const used = hoursLogged(p.project_id);
  const alloc = Number(p.allocated_hours) || 0;
  if (alloc) return `${used} of ${alloc} estimated hours used`;
  return used ? `${used} hours logged` : '';
}

// Primary client projects that are live come first, then live WIPP projects, then everything on hold or not started
function projectGroup(p) {
  if (!p) return 3;
  if (!LIVE.includes(p.status)) return 2;
  return isSecondary(p) ? 1 : 0;
}

// Chain-linked next steps: a task with open subtasks is never shown itself. Its first open subtask
// (by task number, Backlog last) stands in for it, all the way down. That step inherits the parent's
// priority when the parent's is higher, so a High parent always surfaces its next step as High.
// Subtasks in a sequence sort in sequence order; the rest by task number. A step still waiting on an earlier
// step never stands in for its parent: the live step (nothing open ahead of it) does
const sortSubs = (list) => [...list].sort((a, b) => (a.status === 'Backlog') - (b.status === 'Backlog') || bySeq(a, b) || idNum(a.ticket_id) - idNum(b.ticket_id));
function nextStep(t) {
  const kids = sortSubs(subtasksOf(t)).filter((k) => k.status !== 'Backlog' && k.status !== 'Done')
    .sort((a, b) => isWaiting(a) - isWaiting(b));
  const all = sortSubs(subtasksOf(t)).filter((k) => k.status !== 'Backlog');
  const pick = kids[0] || all[0];
  return pick ? nextStep(pick) : t;
}
// Repeating tasks stay out of Up next until the day before they're due.
// Their priority climbs on its own: Low until then, Medium the day before, High on the due date (or overdue).
function repeatState(t) {
  if (!REPEATS.includes(t.repeat)) return null;
  const due = toIso(t.due_date);
  if (!due) return { show: true, priority: t.priority || 'Low' };
  const today = todayIso();
  if (due <= today) return { show: true, priority: 'High' };
  if (due === addDays(today, 1)) return { show: true, priority: 'Medium' };
  return { show: false, priority: 'Low' };
}
// Tasks with a due date (not repeating) climb too, but never drop below what was set:
// Medium from 3 days out, High from the day before through the due date and after
function dueBump(t) {
  const due = toIso(t.due_date);
  if (!due) return null;
  const today = todayIso();
  if (due <= addDays(today, 1)) return 'High';
  if (due <= addDays(today, 3)) return 'Medium';
  return null;
}
const PRI_ORDER = { High: 0, Medium: 1, Low: 2 };
// A task that another open task lists in "Blocked by" is High for whoever has it, so the blocker gets cleared first
const blockedIds = (t) => String(t.blocked_by || '').split(/[\s,]+/).filter(Boolean);
const waitingOn = (t) => state.data.tickets.filter((b) => b.status !== 'Done' && b.ticket_id !== t.ticket_id && blockedIds(b).includes(t.ticket_id));
// ---------- sequences ----------
// A sequence is tasks (and subtasks) in the order they need to happen. Each step is blocked by the step before it,
// and "Blocked by" is what every view honors: only the live step (nothing open ahead of it) shows in Up next and
// the game plan, as High, and steps behind it keep their own priority (Low by default) until their turn.
// Sequences you set up are saved in your hour settings (hours_plan.seqs): an id, a name, the steps in order, and an
// optional kickoff and close-out task (the same task for both makes it the sequence's master). A task can be in
// more than one sequence. Tasks linked through "Blocked by" outside any saved sequence still show as their own
const SEQ_LABEL = 'Sequence';
const isWaiting = (t) => blockedIds(t).some((id) => { const b = state.data.tickets.find((x) => x.ticket_id === id); return b && b.status !== 'Done'; });
function myPlanRaw() {
  const t = (state.data.team || []).find((p) => p.name === state.data.user.name) || {};
  try { return t.hours_plan ? JSON.parse(t.hours_plan) || {} : {}; } catch (e) { return {}; }
}
const seqDefs = () => (myPlanRaw().seqs || []).filter((q) => q && q.id && Array.isArray(q.steps));
// Open tasks come from the task list; finished ones (the dashboard only sends open tasks) from their Log entry
function seqTask(id) {
  const t = state.data.tickets.find((x) => x.ticket_id === id);
  if (t) return t;
  const l = state.data.log.find((x) => x.ticket_id === id && x.source !== 'Partial') || state.data.log.find((x) => x.ticket_id === id);
  return { ticket_id: id, task: l ? l.task : 'Finished task', project: l ? l.project : '', status: 'Done', _fromLog: true };
}
// The "Blocked by" links a saved sequence needs: each step after the one before it, the first step after the
// kickoff, and the close-out after the last step (unless the close-out is the steps' parent, which waits on its
// subtasks anyway)
function seqEdges(def) {
  const st = def.steps || [];
  const e = st.slice(1).map((id, i) => [st[i], id]);
  if (def.kickoff && def.kickoff !== def.closeout && st.length && !st.includes(def.kickoff)) e.push([def.kickoff, st[0]]);
  if (def.closeout && st.length && !st.includes(def.closeout)) {
    // (finished steps read from the Log don't carry their parent, so only the open ones are checked)
    const known = st.map(seqTask).filter((t) => !t._fromLog);
    const parentOfAll = known.length > 0 && known.every((t) => (t.parent_ticket || '') === def.closeout);
    if (!parentOfAll) e.push([st[st.length - 1], def.closeout]);
  }
  return e;
}
function seqBuild(def, implicit = false) {
  const steps = def.steps.map(seqTask);
  const kickoff = def.kickoff ? seqTask(def.kickoff) : null;
  const closeout = def.closeout ? seqTask(def.closeout) : null;
  const master = kickoff && closeout && def.kickoff === def.closeout ? closeout : null;
  const parents = [...new Set(steps.map((t) => t.parent_ticket).filter(Boolean))];
  const parent = parents.length === 1 && steps.every((t) => t.parent_ticket === parents[0]) ? seqTask(parents[0]) : null;
  const live = steps.find((t) => t.status !== 'Done') || null;
  const liveAt = live ? steps.indexOf(live) : steps.length;
  // Steps checked off ahead of the live step stand out until they're dragged back into place
  const ahead = steps.filter((t, i) => i > liveAt && t.status === 'Done');
  const auto = (master || closeout || parent || steps[0] || {}).task || '';
  return { def, implicit, steps, kickoff, closeout, master, parent, live, ahead,
    project: (master || closeout || parent || steps[0] || {}).project, name: def.name || auto, autoName: auto,
    finished: !live && (!closeout || closeout.status === 'Done') };
}
let seqMemo = { src: null, raw: '', list: [] };
function sequences() {
  const T = state.data.tickets;
  const me = (state.data.team || []).find((p) => p.name === state.data.user.name) || {};
  if (seqMemo.src === T && seqMemo.raw === me.hours_plan) return seqMemo.list;
  const defs = seqDefs();
  const managed = new Set(defs.flatMap(seqEdges).map(([a, b]) => `${a}>${b}`));
  const list = defs.map((d) => seqBuild(d)).filter((q) => q.steps.length);
  // "Blocked by" links that no saved sequence makes: each linked group shows as its own sequence
  const byId = Object.fromEntries(T.map((t) => [t.ticket_id, t]));
  const adj = {};
  const link = (a, b) => { (adj[a] = adj[a] || new Set()).add(b); (adj[b] = adj[b] || new Set()).add(a); };
  T.forEach((t) => blockedIds(t).forEach((id) => { if (byId[id] && id !== t.ticket_id && !managed.has(`${id}>${t.ticket_id}`)) link(t.ticket_id, id); }));
  const seen = new Set();
  for (const id of Object.keys(adj).sort((a, b) => idNum(a) - idNum(b))) {
    if (seen.has(id)) continue;
    const comp = []; const stack = [id]; seen.add(id);
    while (stack.length) { const x = stack.pop(); comp.push(byId[x]); adj[x].forEach((y) => { if (!seen.has(y)) { seen.add(y); stack.push(y); } }); }
    list.push(seqBuild({ id: '', name: '', steps: seqTopo(comp).map((t) => t.ticket_id) }, true));
  }
  seqMemo = { src: T, raw: me.hours_plan, list };
  return list;
}
// Steps in order: each after the steps it's blocked by (ties by task number)
function seqTopo(comp) {
  const ids = new Set(comp.map((t) => t.ticket_id));
  const done = new Set();
  const left = [...comp].sort((a, b) => idNum(a.ticket_id) - idNum(b.ticket_id));
  const out = [];
  while (left.length) {
    const i = left.findIndex((t) => blockedIds(t).filter((x) => ids.has(x)).every((x) => done.has(x)));
    const t = left.splice(i < 0 ? 0 : i, 1)[0];
    done.add(t.ticket_id); out.push(t);
  }
  return out;
}
const seqsOf = (t) => (t && t.ticket_id ? sequences().filter((q) => q.steps.some((x) => x.ticket_id === t.ticket_id)) : []);
const seqOf = (t) => seqsOf(t)[0] || null;
const seqPos = (q, t) => q.steps.findIndex((x) => x.ticket_id === t.ticket_id);
const bySeq = (a, b) => { const q = seqsOf(a).find((x) => seqPos(x, b) >= 0); return q ? seqPos(q, a) - seqPos(q, b) : 0; };
const seqName = (q) => q.name;
// Saves a sequence (new, edited, or one that was only linked through "Blocked by"), then brings every task's
// "Blocked by" in line: links this sequence no longer needs come off (unless another sequence still needs them),
// links it needs go on, and other "Blocked by" entries are left alone. Steps just added start Low.
// def null deletes the sequence
async function seqSave(q, def, added = new Set()) {
  const raw = myPlanRaw();
  const id = q && q.def.id ? q.def.id : (def ? `Q-${Date.now().toString(36)}` : '');
  const others = (raw.seqs || []).filter((x) => x && x.id && x.id !== id);
  const keepEdges = new Set(others.flatMap(seqEdges).map(([a, b]) => `${a}>${b}`));
  const oldEdges = q ? (q.implicit ? q.steps.flatMap((t) => blockedIds(t).filter((b) => seqPos(q, { ticket_id: b }) >= 0).map((b) => [b, t.ticket_id])) : seqEdges(q.def)) : [];
  const newDef = def ? { ...def, id } : null;
  const newEdges = newDef ? seqEdges(newDef) : [];
  const want = new Set(newEdges.map(([a, b]) => `${a}>${b}`));
  const touched = new Set([...oldEdges, ...newEdges].map(([, b]) => b));
  const writes = [];
  for (const tid of touched) {
    const t = state.data.tickets.find((x) => x.ticket_id === tid);
    if (!t || t.status === 'Done') continue;
    const cur = blockedIds(t);
    let next = cur.filter((b) => !oldEdges.some(([a, c]) => a === b && c === tid) || want.has(`${b}>${tid}`) || keepEdges.has(`${b}>${tid}`));
    newEdges.filter(([, c]) => c === tid).forEach(([a]) => { if (!next.includes(a)) next.push(a); });
    const upd = {};
    if (next.join(', ') !== cur.join(', ')) upd.blocked_by = next.join(', ');
    if (added.has(tid) && t.priority !== 'Low') upd.priority = 'Low';
    if (Object.keys(upd).length) writes.push({ ticket_id: tid, ...upd });
  }
  for (const tid of added) {
    const t = state.data.tickets.find((x) => x.ticket_id === tid);
    if (t && !touched.has(tid) && t.priority !== 'Low' && t.status !== 'Done') writes.push({ ticket_id: tid, priority: 'Low' });
  }
  for (const w of writes) await post('ticket/update', w);
  const seqs = newDef ? [...others, newDef] : others;
  await post('session', { action: 'hours_setup', hours_plan: { ...raw, seqs } });
  seqMemo = { src: null, raw: '', list: [] };
  return writes.length;
}
function effPriority(t) {
  if (t.ticket_id && waitingOn(t).length && !isWaiting(t)) return 'High';
  const rep = repeatState(t);
  if (rep) return rep.priority;
  const set = t.priority || 'Low';
  const bump = dueBump(t);
  return bump && PRI_ORDER[bump] < PRI_ORDER[set] ? bump : set;
}
const topRank = (a, b) => Math.min(PRIORITY_RANK[a] ?? 2, PRIORITY_RANK[b] ?? 2);
const RANK_NAME = ['High', 'Medium', 'Low'];
function upNext() {
  const d = state.data;
  const ids = openIds();
  const me = d.user.name;
  const seen = new Set();
  return d.tickets
    .filter((t) => isTopLevel(t, ids) && t.status !== 'Backlog' && (repeatState(t) || {}).show !== false)
    .map((root) => {
      const step = nextStep(root);
      const mine = split(step.assignee).includes(me) || (!step.assignee && step !== root && split(root.assignee).includes(me));
      if (!mine || seen.has(step.ticket_id) || step.status === 'Blocked' || (step.status !== 'Done' && isWaiting(step))) return null;
      seen.add(step.ticket_id);
      const parent = step === root ? null : d.tickets.find((x) => x.ticket_id === step.parent_ticket);
      const eff = RANK_NAME[topRank(effPriority(step), effPriority(root))];
      return { ...step, _priority: eff, _from: eff !== effPriority(step) ? root.ticket_id : '', _parent: parent };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const pa = projectOf(a.project); const pb = projectOf(b.project);
      return (PRIORITY_RANK[a._priority] ?? 3) - (PRIORITY_RANK[b._priority] ?? 3)
        || (toIso(a.due_date) || '9999').localeCompare(toIso(b.due_date) || '9999')
        || projectGroup(pa) - projectGroup(pb)
        || tasksOfProject(b.project).length - tasksOfProject(a.project).length
        || idNum(a.ticket_id) - idNum(b.ticket_id);
    })
    .slice(0, 10);
}

// ---------- load ----------
async function load(retried = false, quiet = false) {
  const key = currentKey();
  if (!key) { showGate(); return; }
  if (!quiet) status('Loading…');
  try {
    const res = await fetch(`${API}?key=${encodeURIComponent(key)}`);
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) { showGate('That key did not work. Check your dashboard link.'); status(''); return; }
    if (!res.ok || !body.ok) throw new Error(body.error || `Server answered ${res.status}`);
    // Marker rows left by removed calendar meetings never show on the page
    body.log = (body.log || []).filter((l) => l.source !== 'Removed' && (l.log_id || l.task));
    body.notifications = (body.notifications || []).filter((n) => !state.dismissed.has(n.notif_id));
    state.data = body;
    state.loadedAt = Date.now();
    $('gate').hidden = true;
    render();
    autoActivate();
    alertNew(body.notifications);
    if (!quiet) status('');
  } catch (err) {
    console.error(err);
    if (quiet) return;
    if (!retried) { status('Busy for a moment, trying again…'); setTimeout(() => load(true), 8000); return; }
    status('Could not load the dashboard. Wait a minute, then press Refresh.');
  }
}
// A project that's Ramping up with a start date turns Active on that date
const PRE_START = ['Ramping up'];
async function autoActivate() {
  const today = todayIso();
  state.activated = state.activated || new Set();
  const due = state.data.projects.filter((p) => PRE_START.includes(p.status) && toIso(p.start_date) && toIso(p.start_date) <= today && !state.activated.has(p.project_id));
  for (const p of due) {
    state.activated.add(p.project_id);
    const was = p.status;
    p.status = 'Active';
    try { await post('project', { project_id: p.project_id, status: 'Active' }); status(`${p.display_name} started today, so it's Active now`); setTimeout(() => status(''), 2500); }
    catch (ex) { p.status = was; console.error(ex); }
  }
  if (due.length) render();
}
function showGate(msg) {
  $('gate').hidden = false;
  $('gate-error').textContent = msg || '';
  $('gate-key').focus();
}

// ---------- layout (desktop arrows and mobile fold) ----------
const layoutMode = (view) => (view === 'project' ? state.projLayout : state.layout);
function setLayout(mode) {
  if (route().view === 'project') state.projLayout = mode; else state.layout = mode;
  applyLayout(route().view);
  if (state.data) renderNext();
}
function applyLayout(view) {
  const app = $('app');
  const mode = layoutMode(view);
  for (const m of ['split', 'next', 'projects']) app.classList.toggle(`mode-${m}`, mode === m);
  app.classList.toggle('next-folded', state.nextFolded);
  $('push-left').disabled = mode === 'projects';
  $('push-right').disabled = mode === 'next';
  $('strip-right').textContent = view === 'project' ? 'Project' : 'Projects';
  $('next-fold').setAttribute('aria-expanded', String(!state.nextFolded));
  $('next-fold').setAttribute('aria-label', state.nextFolded ? 'Expand top priorities' : 'Collapse top priorities');
}
// The arrows push the divider: left shrinks Up next, right widens it
const pushLeft = () => setLayout(layoutMode(route().view) === 'next' ? 'split' : 'projects');
const pushRight = () => setLayout(layoutMode(route().view) === 'projects' ? 'split' : 'next');

// ---------- routing ----------
function route() {
  const h = location.hash.replace(/^#/, '');
  if (h.startsWith('project/')) return { view: 'project', id: decodeURIComponent(h.slice(8)) };
  if (h.startsWith('log/')) return { view: 'log', id: decodeURIComponent(h.slice(4)) };
  if (h === 'tasks' || h === 'log' || h === 'hours') return { view: h };
  return { view: 'home' };
}
function render() {
  if (!state.data) return;
  const r = route();
  // The gear by your name opens Settings (account, connections, hour preferences)
  $('hello').replaceChildren(`Hi ${state.data.user.name}`,
    el('button', { type: 'button', class: 'gear', title: 'Settings', 'aria-label': 'Settings', onclick: () => openHoursSetup() }, '⚙'));
  for (const v of ['home', 'tasks', 'log', 'hours', 'project']) $(`view-${v}`).hidden = v !== r.view;
  const wide = r.view === 'tasks' || r.view === 'log' || r.view === 'hours';
  $('next-section').hidden = wide;
  $('app').classList.toggle('full', wide);
  applyLayout(r.view);
  renderNotifs();
  renderSessionBar();
  renderWeekStrip(r.view);
  document.querySelectorAll('.tabs a').forEach((a) => a.setAttribute('aria-current', a.dataset.view === r.view ? 'page' : 'false'));
  renderNext();
  if (r.view === 'home') { renderChips(); renderProjects(); }
  if (r.view === 'tasks') renderTasks();
  if (r.view === 'log') { renderLog(); focusLogItem(r.id); }
  if (r.view !== 'log' || !r.id) state.focusedLog = '';
  if (r.view === 'hours') renderHours();
  if (r.view === 'project') renderProjectPage(r.id);
}

// ---------- task rows (Up next, cards, project page) ----------
const byStatusThenId = (a, b) => (a.status === 'Backlog') - (b.status === 'Backlog') || idNum(a.ticket_id) - idNum(b.ticket_id);

function taskRow(t, opts = {}) {
  const kids = opts.withSubtasks ? subtasksOf(t) : [];
  const expanded = opts.expandAll || state.openTasks.has(t.ticket_id);
  const meta = [
    opts.showProject ? projectName(t.project) : null,
    // Up next stays lean: the color bar shows priority, the card shows project, due date and parent only
    opts.markSub ? null : `${effPriority(t)} priority`,
    t.due_date ? `Due ${t.due_date}` : null,
    !opts.markSub && REPEATS.includes(t.repeat) ? `Repeats ${t.repeat.toLowerCase()}` : null,
    t.status !== 'Open' ? t.status : null,
    opts.markSub ? null : (t.category || null),
    opts.showAssignee ? (t.assignee || 'Unassigned') : null,
    t.blocked_by && !seqOf(t) ? `Waiting on ${t.blocked_by}` : null,
    !opts.markSub && waitingOn(t).length && !seqOf(t) ? `Blocking ${waitingOn(t).map((b) => b.ticket_id).join(', ')}` : null,
  ].filter(Boolean);
  const handoff = handoffFor(t);
  const parent = opts.markSub && t.parent_ticket ? (t._parent || state.data.tickets.find((x) => x.ticket_id === t.parent_ticket)) : null;
  const li = el('li', { class: 'task', 'data-priority': t._priority || effPriority(t) },
    el('input', { type: 'checkbox', class: 'tick', 'aria-label': `Check off ${t.task}`, onchange: (e) => { e.target.checked = false; openComplete(t); } }),
    el('div', {},
      el('button', { type: 'button', class: 'task-open', onclick: () => openTask({ task: t }) },
        el('span', { class: 'task-id' }, t.ticket_id), ' ', el('span', { class: 'task-name' }, t.task)),
      taskStamps(t),
      el('span', { class: 'task-meta' }, meta.map((m) => el('span', {}, m))),
      handoff ? el('span', { class: 'task-handoff' }, handoff) : null,
      opts.markSub && waitingOn(t).length && !seqOf(t) ? el('span', { class: 'task-parent' }, `${waitingOn(t).map((b) => b.ticket_id).join(', ')} is waiting on this`) : null,
      parent ? el('span', { class: 'task-parent' }, 'Subtask of ',
        el('button', { type: 'button', class: 'link', onclick: () => openTask({ task: parent }) }, `${parent.ticket_id} ${parent.task}`)) : null,
      kids.length && !opts.expandAll ? el('button', {
        type: 'button', class: 'link sub-toggle', 'aria-expanded': String(expanded),
        onclick: () => { if (expanded) state.openTasks.delete(t.ticket_id); else state.openTasks.add(t.ticket_id); render(); },
      }, `${expanded ? 'Hide' : 'Show'} ${plural(kids.length, 'subtask')}`) : null,
    ),
    opts.noMs ? null : msBadge(t),
  );
  if (kids.length && expanded) {
    li.append(el('ul', { class: 'task-list sub' }, sortSubs(kids).map((k) => taskRow(k, { showAssignee: true }))));
  }
  return li;
}

// Milestone number on a task: M1, M2... in the project's milestone order (a subtask with none uses its parent's)
function msOfTask(t) {
  const d = state.data;
  let id = t.milestone_id;
  if (!id && t.parent_ticket) { const par = d.tickets.find((x) => x.ticket_id === t.parent_ticket); id = par && par.milestone_id; }
  if (!id) return null;
  const list = d.milestones.filter((m) => m.project_id === t.project);
  const i = list.findIndex((m) => m.milestone_id === id);
  return i < 0 ? null : { n: i + 1, m: list[i] };
}
function msBadge(t) {
  const x = msOfTask(t);
  return x ? el('span', { class: 'ms-badge', title: `Milestone ${x.n}: ${x.m.milestone}` }, `M${x.n}`) : null;
}

// Small stamps on a task: Study for education work, and its step in each sequence it's in (opens that sequence)
function taskStamps(t) {
  const qs = seqsOf(t);
  const masterOf = sequences().filter((q) => (q.closeout && q.closeout.ticket_id === t.ticket_id) || (q.kickoff && q.kickoff.ticket_id === t.ticket_id));
  const study = isEduTicket(t);
  if (!qs.length && !study && !masterOf.length) return null;
  return el('span', { class: 'stamps' },
    study ? el('span', { class: 'stamp study', title: `${STUDY_LABEL} (education)` }, `📖 ${STUDY_LABEL}`) : null,
    ...qs.map((q) => el('button', { type: 'button', class: `stamp seq${q.live && q.live.ticket_id === t.ticket_id ? ' live' : ''}`,
      title: `Open the ${SEQ_LABEL.toLowerCase()}: ${q.name}`, onclick: (e) => { e.stopPropagation(); openSequence(q); } },
      `🔗 ${qs.length > 1 ? `${q.name.slice(0, 18)}${q.name.length > 18 ? '…' : ''}: ` : ''}Step ${seqPos(q, t) + 1} of ${q.steps.length}`)),
    ...masterOf.filter((q) => !qs.includes(q)).map((q) => el('button', { type: 'button', class: 'stamp seq master', title: `Open the ${SEQ_LABEL.toLowerCase()}: ${q.name}`,
      onclick: (e) => { e.stopPropagation(); openSequence(q); } }, `🔗 ${q.master ? 'Master' : q.closeout && q.closeout.ticket_id === t.ticket_id ? 'Close-out' : 'Kickoff'} of ${q.name.slice(0, 22)}`)));
}

// The whole sequence in a pop-up: its name, a kickoff and close-out task (pick the same task for both to make it
// the master), and the steps in order. Finished steps are ticked, the live step highlighted, steps checked off
// ahead of it marked; any step can move up or down or come out, and new ones are added at the end.
// Passing no sequence starts a new one
function openSequence(q, addId) {
  const d = state.data;
  const order = q ? q.steps.map((t) => t.ticket_id) : [];
  const added = new Set();
  if (addId && !order.includes(addId)) { order.push(addId); added.add(addId); }
  const list = el('ol', { class: 'seq-list' });
  const pick = el('select', { class: 'inline-select' });
  const taskOpts = (val) => [el('option', { value: '' }, 'None'),
    ...[...d.tickets].sort((a, b) => idNum(a.ticket_id) - idNum(b.ticket_id)).map((t) => el('option', { value: t.ticket_id, selected: t.ticket_id === val || null }, `${t.ticket_id} ${t.task}`))];
  const kickSel = el('select', { name: 'kickoff' }, taskOpts(q ? q.def.kickoff || (q.parent && !q.def.id ? q.parent.ticket_id : '') : ''));
  const closeSel = el('select', { name: 'closeout' }, taskOpts(q ? q.def.closeout || (q.parent && !q.def.id ? q.parent.ticket_id : '') : ''));
  const draw = () => {
    const steps = order.map(seqTask);
    const live = steps.find((t) => t.status !== 'Done');
    const liveAt = live ? steps.indexOf(live) : steps.length;
    list.replaceChildren(...steps.map((t, i) => {
      const done = t.status === 'Done';
      const ahead = done && i > liveAt;
      return el('li', { class: `seq-step${done ? ' done' : ''}${t === live ? ' live' : ''}${ahead ? ' ahead' : ''}` },
        el('span', { class: 'seq-mark' }, done ? '✓' : t === live ? '▶' : String(i + 1)),
        el('span', { class: 'seq-name' }, el('strong', {}, t.ticket_id), ` ${t.task}`,
          el('em', {}, ahead ? ' done ahead of the live step: move it up' : done ? ' done' : t === live ? ' up next' : ` ${effPriority(t)}`)),
        el('span', { class: 'seq-btns' },
          el('button', { type: 'button', class: 'link', disabled: i === 0 || null, title: 'Move up', onclick: () => { [order[i - 1], order[i]] = [order[i], order[i - 1]]; draw(); } }, '↑'),
          el('button', { type: 'button', class: 'link', disabled: i === order.length - 1 || null, title: 'Move down', onclick: () => { [order[i + 1], order[i]] = [order[i], order[i + 1]]; draw(); } }, '↓'),
          el('button', { type: 'button', class: 'link remove', title: `Take out of the ${SEQ_LABEL.toLowerCase()}`, onclick: () => { order.splice(i, 1); draw(); } }, '×')));
    }));
    const open = d.tickets.filter((t) => t.status !== 'Done' && !order.includes(t.ticket_id))
      .sort((a, b) => String(a.project).localeCompare(String(b.project)) || idNum(a.ticket_id) - idNum(b.ticket_id));
    pick.replaceChildren(el('option', { value: '' }, 'Add a step…'), ...open.map((t) => el('option', { value: t.ticket_id }, `${t.ticket_id} ${t.task} (${projectName(t.project)})${seqsOf(t).length ? ' 🔗' : ''}`)));
  };
  draw();
  const nameIn = el('input', { name: 'seq_name', value: q && q.def.name ? q.def.name : '', placeholder: q ? q.autoName : 'Name this sequence' });
  showDialog(q ? `${SEQ_LABEL}: ${q.name}` : `New ${SEQ_LABEL.toLowerCase()}`, [
    field('Name', nameIn, 'Leave blank to use the master, close-out or parent task'),
    el('div', { class: 'row' },
      field('Kickoff', kickSel, 'Starts the sequence (step 1 waits on it)'),
      field('Close-out', closeSel, 'Checked off last, once every step is done')),
    el('p', { class: 'field-hint' }, 'Pick the same task for both to make it the master. Only the step marked ▶ shows in Up next and the game plan, as High; the steps behind it keep their own priority and show up as each one before them is checked off. A task can be in more than one sequence'),
    list,
    el('div', { class: 'row' }, pick, el('button', { type: 'button', class: 'top-btn', onclick: () => { if (pick.value) { order.push(pick.value); added.add(pick.value); draw(); } } }, 'Add')),
    q && q.def.id ? el('button', { type: 'button', class: 'link remove', onclick: async () => {
      if (!window.confirm(`Delete the ${SEQ_LABEL.toLowerCase()} "${q.name}"? Its tasks stay; only the order between them comes off`)) return;
      $('dialog').close(); status('Saving…'); await seqSave(q, null); await load(); status(`${SEQ_LABEL} deleted`); setTimeout(() => status(''), 1500);
    } }, `Delete this ${SEQ_LABEL.toLowerCase()}`) : null,
  ], async (v) => {
    if (order.length < 1) throw new Error('Add at least one step');
    if (!q && order.length < 2 && !v.closeout && !v.kickoff) throw new Error('A sequence needs at least 2 steps, or a step plus a kickoff or close-out');
    const n = await seqSave(q, { name: String(v.seq_name || '').trim(), steps: [...order], kickoff: v.kickoff || '', closeout: v.closeout || '' }, added);
    await load();
    status(`${SEQ_LABEL} saved${n ? `, ${plural(n, 'task')} relinked` : ''}`); setTimeout(() => status(''), 1500);
  }, 'Save');
}

// Tasks tab: every sequence as a timeline, left to right, one block per step with arrows between them, between
// its kickoff and close-out (or master) when it has them. Long sequences shrink their blocks to just the task number;
// hover a block for a preview, click it to open the task. Drag a task row from the table (or a block from any
// timeline) onto a block to put it just before that step, or onto the + at the end to add it last. A block from
// the same timeline moves; from anywhere else it's added (a task can be in several sequences)
async function seqDrop(q, id, beforeId) {
  const order = q.steps.map((t) => t.ticket_id).filter((x) => x !== id);
  const at = beforeId ? order.indexOf(beforeId) : -1;
  order.splice(at < 0 ? order.length : at, 0, id);
  const isNew = seqPos(q, { ticket_id: id }) < 0;
  try {
    status('Saving…');
    await seqSave(q, { name: q.def.name || '', steps: order, kickoff: q.def.kickoff || '', closeout: q.def.closeout || '' }, isNew ? new Set([id]) : new Set());
    await load();
    status(`${id} ${isNew ? 'added to' : 'moved in'} ${q.name}`); setTimeout(() => status(''), 1500);
  } catch (ex) { status(ex.message); }
}
function renderSequences() {
  const box = $('seq-panel');
  if (!box) return;
  const all = sequences().filter((q) => !(workOnly() && isEdu(projectOf(q.project) || {})));
  const active = all.filter((q) => !q.finished);
  const finished = all.filter((q) => q.finished);
  let open = true;
  try { open = localStorage.getItem('pd_seq_open') !== 'no'; } catch (e) { /* ignore */ }
  const dropOn = (node, q, beforeId) => {
    node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('drop'); });
    node.addEventListener('dragleave', () => node.classList.remove('drop'));
    node.addEventListener('drop', (e) => {
      e.preventDefault(); e.stopPropagation(); node.classList.remove('drop');
      const v = e.dataTransfer.getData('text/plain');
      if (v.startsWith('task:') && v.slice(5) !== beforeId) seqDrop(q, v.slice(5), beforeId);
    });
  };
  const tip = (t, line) => el('span', { class: 'seq-tip', role: 'tooltip' },
    el('strong', {}, `${t.ticket_id} ${t.task}`), el('span', {}, line),
    t.description ? el('span', { class: 'seq-tip-desc' }, String(t.description).slice(0, 160)) : null,
    t._fromLog ? null : el('em', {}, 'Click for details'));
  const endNode = (t, label, cls) => el('button', { type: 'button', class: `seq-node end ${cls}${t.status === 'Done' ? ' done' : ''}`,
    onclick: () => { if (!t._fromLog) openTask({ task: t }); } },
    el('span', { class: 'seq-node-id' }, `${t.status === 'Done' ? '✓ ' : ''}${label}`), el('span', { class: 'seq-node-name' }, t.ticket_id),
    tip(t, `${label}${t.status === 'Done' ? ', done' : ''}`));
  const timeline = (q) => {
    const study = isEdu(projectOf(q.project) || {});
    const doneN = q.steps.filter((t) => t.status === 'Done').length;
    const compact = q.steps.length > 10;
    const prefix = ((q.master || q.closeout || q.parent || {}).task || '').match(/^[A-Z]\d{3}\s/);
    const short = (name) => (prefix && name.startsWith(prefix[0]) ? name.slice(prefix[0].length) : name);
    const track = el('div', { class: `seq-track${compact ? ' compact' : ''}` });
    const arrow = () => el('span', { class: 'seq-arrow', 'aria-hidden': 'true' }, '→');
    if (q.kickoff && !q.master) { track.append(endNode(q.kickoff, 'Kickoff', 'kick')); track.append(arrow()); }
    q.steps.forEach((t, i) => {
      if (i) track.append(arrow());
      const done = t.status === 'Done';
      const ahead = q.ahead.includes(t);
      const node = el('button', { type: 'button', class: `seq-node${done ? ' done' : ''}${q.live === t ? ' live' : ''}${ahead ? ' ahead' : ''}${i >= q.steps.length / 2 ? ' tip-left' : ''}`,
        draggable: 'true', 'aria-label': `Step ${i + 1}: ${t.ticket_id} ${t.task}`,
        ondragstart: (e) => { e.dataTransfer.setData('text/plain', `task:${t.ticket_id}`); e.dataTransfer.effectAllowed = 'move'; },
        onclick: () => { if (!t._fromLog) openTask({ task: t }); } },
        el('span', { class: 'seq-node-id' }, `${done ? '✓ ' : ''}${t.ticket_id}`),
        compact ? null : el('span', { class: 'seq-node-name' }, short(t.task)),
        tip(t, ahead ? `Step ${i + 1} of ${q.steps.length}, done ahead of the live step. Drag it back before ${q.live ? q.live.ticket_id : 'the open steps'}`
          : `Step ${i + 1} of ${q.steps.length}, ${done ? 'done' : q.live === t ? 'up next' : `${effPriority(t)} priority`}${t.est_hours ? `, ${fmtMins(Number(t.est_hours) * 60)}` : ''}`));
      dropOn(node, q, t.ticket_id);
      track.append(node);
    });
    const plus = el('span', { class: 'seq-end', title: 'Drop a task here to add it as the last step' }, '+');
    dropOn(plus, q, null);
    track.append(plus);
    if (q.closeout) { track.append(arrow()); track.append(endNode(q.closeout, q.master ? 'Close out' : 'Close-out', 'close')); }
    return el('div', { class: `seq-row${study ? ' study' : ''}${q.finished ? ' finished' : ''}` },
      el('div', { class: 'seq-row-head' },
        el('button', { type: 'button', class: 'seq-title', title: `Open the ${SEQ_LABEL.toLowerCase()}`, onclick: () => openSequence(q) }, q.name),
        q.master ? el('span', { class: 'stamp seq master' }, `Master ${q.master.ticket_id}`) : null,
        el('span', { class: 'seq-proj' }, projectName(q.project)),
        el('span', { class: 'seq-count' }, `${doneN} of ${q.steps.length} done${q.live ? `, up next ${q.live.ticket_id}` : ''}`),
        q.ahead.length ? el('span', { class: 'seq-warn' }, `${q.ahead.map((t) => t.ticket_id).join(', ')} done ahead of the live step`) : null),
      track);
  };
  const det = el('details', { class: 'panel seq-panel', open: open || null },
    el('summary', { class: 'projects-head' }, el('h3', {}, `${SEQ_LABEL}s`), el('span', { class: 'field-hint' }, `${active.length} active${finished.length ? `, ${finished.length} finished` : ''}`)),
    el('div', { class: 'card-actions' }, el('button', { type: 'button', class: 'top-btn', onclick: () => openSequence(null) }, `New ${SEQ_LABEL.toLowerCase()}`),
      el('span', { class: 'field-hint' }, 'Drag a task from the table onto a block to put it before that step, or onto + to add it last')),
    active.length ? el('div', { class: 'seq-rows' }, active.map(timeline)) : el('p', { class: 'meter-empty' }, `No ${SEQ_LABEL.toLowerCase()}s yet. Start one to put tasks in the order they need to happen.`),
    finished.length ? el('details', { class: 'seq-finished' }, el('summary', {}, `Finished (${finished.length})`), el('div', { class: 'seq-rows' }, finished.map(timeline))) : null);
  det.addEventListener('toggle', () => { try { localStorage.setItem('pd_seq_open', det.open ? 'yes' : 'no'); } catch (e) { /* ignore */ } });
  box.replaceChildren(det);
}

// Top 5 normally; top 10 when Up next is widened or "Show top 10" is open
function renderNext() {
  const all = upNext().filter((t) => !eduHidden(t));
  const wide = layoutMode(route().view) === 'next';
  const count = wide || state.nextMore ? 10 : UP_NEXT_COUNT;
  const items = all.slice(0, count);
  const more = !wide && all.length > UP_NEXT_COUNT
    ? el('li', { class: 'next-more' }, el('button', { type: 'button', class: 'link', onclick: () => { state.nextMore = !state.nextMore; renderNext(); } },
      state.nextMore ? 'Show top 5' : `Show top ${Math.min(10, all.length)}`))
    : null;
  $('next-list').replaceChildren(...(items.length
    ? items.map((t) => taskRow(t, { showProject: true, markSub: true }))
    : [el('li', { class: 'next-empty' }, 'No tasks have been assigned to you yet. Set up a new project or assign yourself a task to see your top priorities here.')]), ...(more ? [more] : []));
}

// ---------- dashboard ----------
function renderChips() {
  const d = state.data;
  const make = (value, label) => el('button', {
    class: 'chip', type: 'button', 'aria-pressed': String(state.client === value),
    onclick: () => { state.client = value; render(); },
  }, label);
  $('client-chips').replaceChildren(make('all', 'All clients'), ...d.clients.filter((c) => !(workOnly() && c.relationship === 'Education')).map((c) => make(c.client, c.client)), workOnlyToggle());
}

// Pinned projects sit at the top of the list, whatever their status
function pinButton(p) {
  const on = isPinned(p);
  return el('button', { type: 'button', class: `pin-btn${on ? ' on' : ''}`, 'aria-pressed': String(on),
    'aria-label': on ? `Unpin ${p.display_name}` : `Pin ${p.display_name} to the top`, title: on ? 'Unpin' : 'Pin to the top',
    onclick: async () => {
      p.pinned = on ? '' : 'yes';
      render();
      try { await post('project', { project_id: p.project_id, pinned: p.pinned }); }
      catch (ex) { p.pinned = on ? 'yes' : ''; render(); status(`Could not save: ${ex.message}`); }
    } },
  );
}
// SVG needs its own namespace, so the pin icon is set as markup
const PIN_SVG = (on) => `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M15 3l6 6-3 1-4 4 1 5-2 2-4-4-5 5-1-1 5-5-4-4 2-2 5 1 4-4z" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
const isPinned = (p) => String(p.pinned || '').toLowerCase() === 'yes';
function sortProjects(list) {
  return list.sort((a, b) => isPinned(b) - isPinned(a)
    || statusRank(a.status) - statusRank(b.status)
    || isSecondary(a) - isSecondary(b)
    || tasksOfProject(b.project_id).length - tasksOfProject(a.project_id).length
    || a.display_name.localeCompare(b.display_name));
}

function renderProjects() {
  const d = state.data;
  const wrap = $('project-groups');
  wrap.replaceChildren();
  if (new URLSearchParams(location.search).get('preview') === 'maintenance') wrap.append(...maintenancePreview());
  if (state.client !== 'all') {
    const c = d.clients.find((x) => x.client === state.client);
    if (c) wrap.append(clientCard(c));
  }
  const projects = sortProjects(d.projects
    .filter((p) => state.client === 'all' || p.client === state.client)
    .filter((p) => !(workOnly() && isEdu(p)))
    .filter((p) => state.showClosed || !CLOSED.includes(p.status)));
  if (!projects.length) wrap.append(el('p', { class: 'meter-empty' }, 'No open projects here. Tick "Show done and canceled" to see the rest.'));
  for (const p of projects) wrap.append(projectCard(p));
}

function taskCounts(projectId) {
  const tasks = tasksOfProject(projectId);
  const ids = new Set(tasks.map((t) => t.ticket_id));
  const top = tasks.filter((t) => isTopLevel(t, ids)).length;
  const sub = tasks.length - top;
  if (!tasks.length) return '';
  return sub ? `${plural(sub, 'open subtask')} from ${plural(top, 'open task')}` : plural(top, 'open task');
}

// The status bubble doubles as a dropdown so status can change right from the card
function statusPicker(p) {
  if (String(p.project_id).startsWith('preview')) return el('span', { class: 'project-status', 'data-status': p.status }, p.status);
  return el('select', {
    class: 'project-status status-select', 'data-status': p.status, 'aria-label': `Status for ${p.display_name}`,
    onchange: async (e) => {
      try {
        status('Saving…');
        await post('project', { project_id: p.project_id, status: e.target.value });
        await load();
        status('Status saved');
        setTimeout(() => status(''), 1500);
      } catch (ex) { status(`Could not save: ${ex.message}`); e.target.value = p.status; }
    },
  }, PROJECT_STATUSES.map((s) => el('option', { value: s, selected: s === p.status }, s)));
}

// Project card description: 3 lines at a glance; a See more button sits on the third line when the text runs longer
function clampedNote(text, key) {
  const open = state.openNotes.has(key);
  const note = el('p', { class: `project-note clamp${open ? ' open' : ''}` }, text);
  const btn = el('button', { type: 'button', class: 'link see-more', 'aria-expanded': String(open), onclick: () => {
    if (open) state.openNotes.delete(key); else state.openNotes.add(key);
    render();
  } }, open ? 'See less' : 'See more');
  const wrap = el('div', { class: `note-wrap${open ? ' open' : ''}` }, note, btn);
  // Only keep the button when the text is actually cut off
  if (!open) requestAnimationFrame(() => { if (note.isConnected && note.scrollHeight <= note.clientHeight + 1) btn.remove(); });
  return wrap;
}

function projectCard(p) {
  const open = state.openCards.has(p.project_id);
  const tasks = tasksOfProject(p.project_id);
  const ids = new Set(tasks.map((t) => t.ticket_id));
  const top = tasks.filter((t) => isTopLevel(t, ids)).sort(byStatusThenId);
  const facts = [taskCounts(p.project_id), hoursText(p), p.members ? `Team: ${p.members}` : '', p.client_contacts ? `${p.client} contacts: ${p.client_contacts}` : ''].filter(Boolean);
  const isPreview = String(p.project_id).startsWith('preview');
  return el('article', { class: `project${CLOSED.includes(p.status) ? ' closed' : ''}` },
    el('h3', { class: isEdu(p) ? 'edu-title' : null }, isPreview ? p.display_name : el('a', { href: `#project/${encodeURIComponent(p.project_id)}`, class: 'project-link' }, p.display_name)),
    statusPicker(p),
    el('div', { class: 'project-body' },
      p.notes ? clampedNote(p.notes, p.project_id) : null,
      p.status === 'Maintenance' ? maintenanceRow(p) : meter(p),
      facts.length ? el('div', { class: 'project-facts' }, facts.map((f) => el('span', {}, f))) : null,
      split(p.tools).length ? el('div', { class: 'tags', 'aria-label': 'Tools' }, split(p.tools).map((t) => el('span', { class: 'tag' }, t))) : null,
      isPreview ? null : el('div', { class: 'card-actions' },
        el('button', { type: 'button', class: 'link', 'aria-expanded': String(open), onclick: () => {
          if (open) state.openCards.delete(p.project_id); else state.openCards.add(p.project_id);
          render();
        } }, open ? 'Hide tasks' : `Show tasks (${top.length})`),
        el('button', { type: 'button', class: 'link', onclick: () => openTask({ project: p.project_id }) }, 'Add task'),
        el('a', { class: 'link', href: `#project/${encodeURIComponent(p.project_id)}` }, 'Open project'),
        // Quick tasks (pinned ones as their own buttons, then the lightning icon) sit next to the pin
        el('span', { class: 'card-tools' }, ...quickButtons(p),
          (() => { const b = pinButton(p); b.innerHTML = PIN_SVG(isPinned(p)); return b; })()),
      ),
      open ? (top.length ? el('ul', { class: 'task-list' }, top.map((t) => taskRow(t, { withSubtasks: true, showAssignee: true })))
        : el('p', { class: 'meter-empty' }, 'No open tasks on this project.')) : null,
    ),
  );
}

// One block per milestone; each block fills by its own tasks and locks full when the milestone is Done.
function meter(p) {
  if (p.segments && p.segments.length) {
    const current = p.segments.find((s) => s.status !== 'Done');
    return el('div', { class: 'meter-wrap' },
      el('div', { class: 'meter', role: 'img', 'aria-label': `${p.progress}% complete across ${p.segments.length} milestones` },
        p.segments.map((s) => el('div', {
          class: `seg${s.status === 'Done' ? ' done' : ''}`,
          style: `flex: ${s.share} 1 0`, title: `${s.milestone}: ${Math.round(s.fill * 100)}%`,
        }, el('div', { class: 'seg-fill', style: `width: ${Math.round(s.fill * 100)}%` }))),
      ),
      el('div', { class: 'meter-labels' },
        el('span', {}, current ? `Now: ${current.milestone}` : 'All milestones done'),
        el('span', { class: 'meter-pct' }, `${p.progress}%`),
      ),
    );
  }
  if (p.progress !== null && p.progress !== undefined) {
    return el('div', { class: 'meter-wrap' },
      el('div', { class: 'meter', role: 'img', 'aria-label': `${p.progress}% complete` },
        el('div', { class: 'seg', style: 'flex: 1 1 0' }, el('div', { class: 'seg-fill', style: `width: ${p.progress}%` }))),
      el('div', { class: 'meter-labels' }, el('span', {}, 'Set by hand'), el('span', { class: 'meter-pct' }, `${p.progress}%`)),
    );
  }
  return el('p', { class: 'meter-empty' }, 'No milestones yet');
}

// ---------- maintenance ----------
// Maintenance gauge: 100% means everything is handled. Each open task takes 10% off, so 10 or more reads 0%.
// A repeating check-in doesn't count until the day before it's due
function maintenanceOpen(p) {
  const tomorrow = addDays(todayIso(), 1);
  return tasksOfProject(p.project_id).filter((t) => t.status !== 'Backlog' && t.status !== 'Done' && t.status !== 'Canceled'
    && !(t.repeat && toIso(t.due_date) && toIso(t.due_date) > tomorrow));
}
const maintenanceScore = (n) => Math.max(0, 100 - n * 10);
const STAGES = [
  [10, 'overload', 'Needs active attention', 'Lots of open work here. Consider switching this project to Active until it\'s back in maintenance.'],
  [8, 'high', 'High maintenance', 'A high number of open tasks. Raise the priority on a few to clear them sooner.'],
  [4, 'moderate', 'Moderate maintenance', 'Several open tasks. Check in a few times a week.'],
  [1, 'low', 'Low maintenance', 'Worth a glance a couple times a week.'],
  [0, 'solid', 'Solid', 'Everything is handled.'],
];
const stageFor = (n) => STAGES.find(([min]) => n >= min);
function gauge(n) {
  const [, stage, label] = stageFor(n);
  const score = maintenanceScore(n);
  return el('div', { class: 'gauge', 'data-stage': stage, role: 'img', 'aria-label': `Maintenance ${score}% handled, ${label}` },
    el('span', {}, `${score}%`));
}
function maintenanceRow(p) {
  const n = p._previewOpen !== undefined ? p._previewOpen : maintenanceOpen(p).length;
  let [, , label, detail] = stageFor(n);
  // All clear: point at the next check-in, or ask for one
  if (!n && p._previewOpen === undefined) {
    const repeats = tasksOfProject(p.project_id).filter((t) => t.repeat).sort((a, b) => String(toIso(a.due_date)).localeCompare(String(toIso(b.due_date))));
    detail = repeats.length
      ? `Everything is handled. Next check-in${toIso(repeats[0].due_date) ? ` ${shortDate(toIso(repeats[0].due_date))}` : ''}: ${repeats[0].task}`
      : el('span', { class: 'maint-ask' }, 'No recurring check-in is set for this maintenance project. Add a recurring task, or mark the project Done.');
  }
  const last = p.segments && p.segments.length ? p.segments[p.segments.length - 1].milestone : '';
  // No milestones means an ongoing catch-all project (like WIPP General), not a finished build
  const ongoing = !last;
  const phase = last ? last.split(' - ')[0] : '';
  return el('div', { class: 'maint' },
    el('div', { class: 'maint-done' },
      el('div', { class: 'maint-arrow' }, el('span', {}, ongoing ? 'Ongoing' : 'Complete')),
      el('p', { class: 'maint-caption' }, ongoing ? 'Ongoing, no milestones' : `${phase} complete, in maintenance mode`)),
    el('div', { class: 'maint-gauge' }, gauge(n), el('div', { class: 'gauge-text' }, el('strong', {}, label), detail)),
  );
}
function maintenancePreview() {
  const base = projectOf('P-001') || { segments: [] };
  return [12, 8, 5, 2, 0].map((n) => projectCard({
    ...base, project_id: `preview-${n}`, display_name: `Preview - ${stageFor(n)[2]}`, _previewOpen: n,
    status: 'Maintenance', notes: 'Sample card, only shown with the preview link',
    open_tickets: 0, tools: '', members: '',
  }));
}

// ---------- project page ----------
function renderProjectPage(id) {
  const d = state.data;
  const view = $('view-project');
  const p = projectOf(id);
  if (!p) { view.replaceChildren(el('p', {}, 'That project was not found. ', el('a', { href: '#' }, 'Back to the dashboard'))); return; }
  const c = clientOf(p);
  const tasks = tasksOfProject(id);
  const ids = new Set(tasks.map((t) => t.ticket_id));
  const top = tasks.filter((t) => isTopLevel(t, ids)).sort(byStatusThenId);
  const milestones = d.milestones.filter((m) => m.project_id === id);
  const log = d.log.filter((l) => l.project === id);
  const fact = (label, value) => (value ? [el('dt', {}, label), el('dd', {}, value)] : []);
  const dates = [p.start_date, p.end_date].filter(Boolean).join(' to ');
  const hours = [hoursText(p) || '0 hours logged', p.weekly_hours ? `${p.weekly_hours} per week` : ''].filter(Boolean).join(', ');

  view.replaceChildren(
    el('a', { href: '#', class: 'link back' }, 'Back to the dashboard'),
    el('div', { class: 'page-head' },
      el('h2', {}, p.display_name),
      statusPicker(p)),
    p.notes ? el('p', { class: 'page-note' }, p.notes) : null,
    el('div', { class: 'page-grid' },
      el('div', { class: 'panel' },
        el('h3', {}, 'Progress'),
        p.status === 'Maintenance' ? maintenanceRow(p) : meter(p),
        milestones.length ? el('ol', { class: 'milestones' }, milestones.map((m, i) => {
          const open = tasks.filter((t) => t.status !== 'Done' && (msOfTask(t) || {}).m === m).length;
          return el('li', { 'data-status': m.status },
            el('button', { type: 'button', class: 'link ms-jump', title: 'Show this milestone\'s open tasks', onclick: () => {
              const g = document.getElementById(`ms-group-${m.milestone_id}`);
              if (g) { g.open = true; g.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
            } }, el('span', { class: 'ms-badge' }, `M${i + 1}`), el('strong', {}, m.milestone)),
            el('span', {}, [m.status, m.target_date ? `target ${m.target_date}` : '', open ? `${plural(open, 'open task')}` : 'no open tasks'].filter(Boolean).join(', ')));
        })) : null),
      el('div', { class: 'panel' },
        el('h3', {}, 'Details'),
        el('dl', { class: 'facts' },
          fact('Client', [c.company_name || p.client, c.primary_contacts ? ` (${c.primary_contacts})` : ''].join('')),
          fact('Time type', p.time_type || ''),
          fact('Owner', p.owner), fact('Team', p.members), fact('Timeframe', dates), fact('Hours', hours),
          fact('Categories', p.categories), fact('Tools', p.tools)),
        el('button', { type: 'button', class: 'link', onclick: () => openProject(p) }, 'Edit project')),
      el('div', { class: 'panel' },
        el('h3', {}, 'Links'),
        parseLinks(p.links).length
          ? el('ul', { class: 'links' }, parseLinks(p.links).map((l) => el('li', {}, el('a', { href: l.url, target: '_blank', rel: 'noopener' }, l.name))))
          : el('p', { class: 'meter-empty' }, 'No links yet. Add the project folder and docs with Edit project.')),
    ),
    typeof workloadProjectPanel === 'function' ? workloadProjectPanel(p) : null,
    el('div', { class: 'panel' },
      el('div', { class: 'projects-head' },
        el('h3', {}, `Tasks${tasks.length ? ` (${taskCounts(id)})` : ''}`),
        el('button', { type: 'button', class: 'link', onclick: () => openTask({ project: id }) }, 'Add task')),
      !top.length ? el('p', { class: 'meter-empty' }, 'No open tasks on this project.')
        : milestones.length ? [...milestones.map((m, i) => ({ key: m.milestone_id, label: `M${i + 1} ${m.milestone}`, m })), { key: '', label: 'No milestone', m: null }]
          .map((g) => ({ ...g, rows: top.filter((t) => ((msOfTask(t) || {}).m || null) === g.m) }))
          .filter((g) => g.rows.length)
          .map((g) => el('details', { class: 'ms-group', id: `ms-group-${g.key || 'none'}`, open: true },
            el('summary', {}, el('span', { class: 'fold-caret', 'aria-hidden': 'true' }, '▸'), g.label, el('span', { class: 'week-head-sum' }, plural(g.rows.length, 'open task'))),
            el('ul', { class: 'task-list' }, g.rows.map((t) => taskRow(t, { withSubtasks: true, expandAll: true, showAssignee: true, noMs: true })))))
          : el('ul', { class: 'task-list' }, top.map((t) => taskRow(t, { withSubtasks: true, expandAll: true, showAssignee: true })))),
    el('div', { class: 'panel' },
      el('h3', {}, 'Log'),
      log.length ? logList(log, false) : el('p', { class: 'meter-empty' }, 'Checked-off tasks for this project will show up here.')),
  );
}

// ---------- all tasks (list and ticketing mode) ----------
const COLUMNS = [
  ['ticket_id', 'ID', (t) => idNum(t.ticket_id)],
  ['task', 'Task', (t) => t.task.toLowerCase()],
  ['project', 'Project', (t) => projectName(t.project)],
  ['category', 'Category', (t) => (t.category || '~').toLowerCase()],
  ['assignee', 'Assignee', (t) => t.assignee || '~'],
  ['priority', 'Priority', (t) => PRIORITY_RANK[t.priority] ?? 3],
  ['status', 'Status', (t) => TASK_STATUS_RANK[t.status] ?? 9],
  ['milestone_id', 'Milestone', (t) => t.milestone_id || '~'],
  ['due_date', 'Due', (t) => toIso(t.due_date) || '9999'],
];

async function quickSave(t, key, value) {
  try {
    status('Saving…');
    await post('ticket/update', { ticket_id: t.ticket_id, [key]: value });
    await load();
    status('Saved');
    setTimeout(() => status(''), 1500);
  } catch (ex) { status(`Could not save: ${ex.message}`); }
}

function renderTasks() {
  const d = state.data;
  renderSequences();
  const f = state.filter;
  const sel = (key, label, options) => field(label, el('select', {
    onchange: (e) => { f[key] = e.target.value; render(); },
  }, options.map(([v, l]) => el('option', { value: v, selected: f[key] === v }, l))));
  const cats = [...new Set(d.tickets.map((t) => t.category).filter(Boolean))].sort();
  $('task-filters').replaceChildren(
    sel('project', 'Project', [['', 'All projects'], ...sortProjects(d.projects.filter((p) => tasksOfProject(p.project_id).length)).map((p) => [p.project_id, p.display_name])]),
    sel('assignee', 'Assignee', [['', 'Everyone'], ['-', 'Unassigned'], ...d.people.map((n) => [n, n])]),
    sel('category', 'Category', [['', 'All categories'], ...cats.map((c) => [c, c])]),
  );
  $('ticketing').checked = state.ticketing;
  // Unassigned count by the title: one click shows just those, in ticketing mode so they can be assigned
  const unassigned = d.tickets.filter((t) => !String(t.assignee || '').trim()).length;
  $('tasks-title').parentElement.querySelectorAll('.unassigned-pill').forEach((n) => n.remove());
  if (unassigned) {
    const showing = f.assignee === '-' && state.ticketing;
    $('tasks-title').after(el('button', { type: 'button', class: `unassigned-pill${showing ? ' on' : ''}`, title: showing ? 'Show everyone again' : 'Show only unassigned tasks, in ticketing mode',
      onclick: () => { if (showing) { f.assignee = ''; } else { f.assignee = '-'; state.ticketing = true; } render(); } },
    `${unassigned} unassigned`, showing ? ' ×' : ''));
  }

  const ids = openIds();
  const match = (t) => (!f.project || t.project === f.project)
    && (!f.assignee || (f.assignee === '-' ? !t.assignee : split(t.assignee).includes(f.assignee)))
    && (!f.category || t.category === f.category);
  const tops = d.tickets.filter((t) => isTopLevel(t, ids)).filter((t) => match(t) || subtasksOf(t).some(match));
  const [, , keyFn] = COLUMNS.find(([k]) => k === state.sort.key);
  const cmp = (a, b) => {
    const x = keyFn(a); const y = keyFn(b);
    return (x < y ? -1 : x > y ? 1 : 0) * state.sort.dir || idNum(a.ticket_id) - idNum(b.ticket_id);
  };
  const columns = state.ticketing ? COLUMNS : COLUMNS.filter(([k]) => k !== 'milestone_id');

  const head = el('tr', {}, columns.map(([k, label]) => {
    const active = state.sort.key === k;
    return el('th', { scope: 'col', 'aria-sort': active ? (state.sort.dir === 1 ? 'ascending' : 'descending') : 'none' },
      el('button', { type: 'button', class: 'sort', onclick: () => {
        state.sort = { key: k, dir: active ? -state.sort.dir : 1 };
        render();
      } }, label, active ? (state.sort.dir === 1 ? ' ▲' : ' ▼') : ''));
  }), el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, 'Check off')));

  const pick = (t, key, options, label) => el('select', {
    class: 'inline-select', 'aria-label': `${label} for ${t.ticket_id}`,
    onchange: (e) => quickSave(t, key, e.target.value),
  }, options.map(([v, l]) => el('option', { value: v, selected: String(t[key] || '') === String(v) }, l)));

  const row = (t, isSub) => {
    const kids = isSub ? [] : subtasksOf(t);
    const open = state.openTasks.has(t.ticket_id);
    const p = projectOf(t.project) || {};
    const cells = {
      ticket_id: el('td', { class: 'id-cell' }, t.ticket_id),
      task: el('td', { class: 'task-cell' },
        el('button', { type: 'button', class: 'task-open', onclick: () => openTask({ task: t }) }, el('span', { class: 'task-name' }, t.task)),
        state.ticketing ? null : msBadge(t),
        taskStamps(t),
        kids.length ? el('button', { type: 'button', class: 'link sub-toggle', 'aria-expanded': String(open), onclick: () => {
          if (open) state.openTasks.delete(t.ticket_id); else state.openTasks.add(t.ticket_id);
          render();
        } }, `${open ? 'Hide' : 'Show'} ${plural(kids.length, 'subtask')}`) : null),
      project: el('td', {}, state.ticketing
        ? pick(t, 'project', sortProjects([...d.projects]).map((x) => [x.project_id, x.display_name]), 'Project')
        : projectName(t.project)),
      category: el('td', {}, state.ticketing
        ? [el('input', { class: 'inline-select', value: t.category || '', list: `cats-${t.ticket_id}`, 'aria-label': `Category for ${t.ticket_id}`,
          onchange: (e) => quickSave(t, 'category', e.target.value) }),
        el('datalist', { id: `cats-${t.ticket_id}` }, split(p.categories).map((c) => el('option', { value: c })))]
        : (t.category || '')),
      assignee: el('td', {}, state.ticketing ? el('select', {
        class: 'inline-select', 'aria-label': `Assignee for ${t.ticket_id}`,
        onchange: (e) => (e.target.value === d.user.name ? quickSave(t, 'assignee', e.target.value) : openHandoff(t, e.target.value)),
      }, [['', 'Unassigned'], ...d.people.map((n) => [n, n])].map(([v, l]) => el('option', { value: v, selected: String(t.assignee || '') === v }, l)))
        : (t.assignee || 'Unassigned')),
      priority: el('td', {}, state.ticketing ? pick(t, 'priority', [['High', 'High'], ['Medium', 'Medium'], ['Low', 'Low']], 'Priority')
        : el('span', { class: 'pill', 'data-priority': effPriority(t) }, effPriority(t))),
      status: el('td', {}, state.ticketing ? pick(t, 'status', TASK_STATUSES.map((s) => [s, s]), 'Status') : t.status),
      milestone_id: el('td', {}, pick(t, 'milestone_id', [['', 'None'], ...d.milestones.filter((m) => m.project_id === t.project).map((m) => [m.milestone_id, m.milestone])], 'Milestone')),
      due_date: el('td', { class: 'nowrap' }, t.due_date || ''),
    };
    // Drag any open task onto a sequence card above to add it as that sequence's last step
    return el('tr', { class: isSub ? 'sub-row' : '', draggable: t.status !== 'Done' ? 'true' : null,
      ondragstart: (e) => { e.dataTransfer.setData('text/plain', `task:${t.ticket_id}`); e.dataTransfer.effectAllowed = 'link'; } },
      columns.map(([k]) => cells[k]),
      el('td', {}, el('input', { type: 'checkbox', class: 'tick', 'aria-label': `Check off ${t.task}`, onchange: (e) => { e.target.checked = false; openComplete(t); } })));
  };

  const rows = [];
  for (const t of tops.sort(cmp)) {
    rows.push(row(t, false));
    if (state.openTasks.has(t.ticket_id)) for (const k of subtasksOf(t).sort((a, b) => bySeq(a, b) || cmp(a, b))) rows.push(row(k, true));
  }
  $('task-table').classList.toggle('ticketing', state.ticketing);
  $('task-table').replaceChildren(rows.length
    ? el('table', { class: 'tasks-table' }, el('thead', {}, head), el('tbody', {}, rows))
    : el('p', { class: 'meter-empty' }, 'No open tasks match these filters.'));
}

// ---------- log ----------
function logList(entries, showProject) {
  return el('ol', { class: 'log-list' }, entries.map((l) => logItem(l, showProject)));
}
// A button that needs a second click within 4 seconds to run (no browser confirm boxes)
function armButton(label, confirmLabel, run, cls = 'link remove') {
  const btn = el('button', { type: 'button', class: cls }, label);
  let armed = false;
  btn.addEventListener('click', async () => {
    if (!armed) { armed = true; btn.textContent = confirmLabel; setTimeout(() => { armed = false; btn.textContent = label; }, 4000); return; }
    btn.disabled = true;
    try { await run(); } catch (ex) { btn.disabled = false; status(`Could not save: ${ex.message}`); }
  });
  return btn;
}
// Removes one Log entry. A closed task stays closed; only its Log entry goes
async function deleteLogEntry(l) {
  await post('session', { action: 'log_delete', log_id: l.log_id });
  if ($('dialog').open) $('dialog').close();
  await load();
  status('Entry deleted'); setTimeout(() => status(''), 1500);
}
const deleteEntryButton = (l) => armButton('Delete entry',
  l.ticket_id && l.source !== 'Partial' ? 'Delete? The task stays closed. Click again' : 'Delete? Click again', () => deleteLogEntry(l));
// Removes a session: extras go with it, task check-offs stay in the Log as standalone entries, its plan block unlocks
async function deleteSession(s) {
  await post('session', { action: 'session_delete', session_id: s.session_id });
  for (const [ws, g] of Object.entries(state.gp || {})) {
    const b = (g.blocks || []).find((x) => x.session_id === s.session_id);
    if (b && typeof gpChanged === 'function') {
      const hadEdits = g.dirty;
      b.session_id = ''; b.status = 'planned'; g.msg = `${s.session_id} deleted. Its block is open again.`; gpChanged(ws);
      if (!hadEdits) gpSave(ws, true);
    }
  }
  if ($('dialog').open) $('dialog').close();
  await load();
  status(`${s.session_id} deleted`); setTimeout(() => status(''), 1500);
}

function logItem(l, showProject) {
  return el('li', { class: 'log-item' },
    el('div', { class: 'log-head' },
      el('strong', {}, l.source === 'Calendar' ? `MEETING: ${l.task}` : [l.ticket_id, l.task].filter(Boolean).join(' ') + (l.source === 'Partial' ? ' (progress)' : '')),
      el('span', {}, [l.completed_at, l.completed_by, l.actual_hours ? `${l.actual_hours} h` : ''].filter(Boolean).join(', '))),
    el('div', { class: 'type-chips' },
      isEduLog(l) && l.source !== 'Calendar' ? el('span', { class: 'type-chip study' }, STUDY_LABEL) : el('span', { class: 'type-chip', 'data-type': typeOf(l) }, typeOf(l)),
      l.source === 'Calendar' || l.source === 'Extra' ? el('span', { class: 'type-chip' }, l.source === 'Calendar' ? 'From calendar' : 'Session extra') : null),
    showProject ? el('p', { class: 'log-project' }, projectName(l.project)) : null,
    l.what_was_done ? el('p', { class: 'log-summary' }, l.what_was_done) : null,
    l.handoff ? el('p', { class: 'task-handoff' }, `Handed off. ${l.handoff}`) : null,
    l.est_hours !== undefined && l.est_hours !== '' && l.actual_hours !== '' ? el('p', { class: 'log-est' }, `Estimated ${fmtMins(Number(l.est_hours) * 60)}, took ${fmtMins(Number(l.actual_hours) * 60)}`) : null,
    // Meetings: the findings and outcome sit in their own expandable section
    l.source === 'Calendar' && l.what_changed ? el('details', { class: 'meeting-findings' },
      el('summary', {}, 'Meeting findings and outcome'),
      el('div', { class: 'findings-text' }, l.what_changed)) : null,
    el('dl', { class: 'log-notes' },
      l.what_changed && l.source !== 'Calendar' ? [el('dt', {}, 'Changed or found'), el('dd', {}, l.what_changed)] : null,
      l.next_steps ? [el('dt', {}, 'Next'), el('dd', {}, l.next_steps)] : null),
    l.completed_by === state.data.user.name ? el('div', { class: 'card-actions log-actions' },
      el('button', { type: 'button', class: 'link', onclick: () => openLogEdit(l) }, 'Edit entry'),
      deleteEntryButton(l)) : null,
  );
}

// "yyyy-MM-dd HH:mm" for sorting, whichever way the sheet wrote the date
const stampOf = (v) => { const s = String(v || ''); const day = toIso(s.slice(0, 10)) || toIso(s.split(' ')[0]); const time = (s.match(/(\d{1,2}:\d{2})/) || [])[1] || '00:00'; return day ? `${day} ${time.padStart(5, '0')}` : ''; };
// Older sessions saved an auto recap ("Project: task, task" per line); that's now the "Covered" list, so hide it
const ownRecap = (text) => {
  const lines = String(text || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const names = state.data.projects.map((p) => p.display_name).concat('No project');
  return lines.length && !lines.every((x) => names.some((n) => x.startsWith(`${n}:`))) ? text : '';
};
function sessionGroup(s, entries, isLive) {
  const projects = [...new Set(entries.map((l) => l.project).filter(Boolean))];
  const hours = isLive ? round2(sessionMinutes(s) / 60) : (s.hours || 0);
  const when = isLive ? `In progress since ${clock(s.start)}${s.status === 'Paused' ? ' (paused)' : ''}` : `${clock(s.start)} to ${clock(s.end)}`;
  // Collapsed by default; remembers which ones you opened until the page reloads
  state.openSessions = state.openSessions || new Set();
  const covered = buildRecap(entries.filter((l) => !/^misc\b/i.test(String(l.task || '')))
    .map((l) => ({ task: l.source === 'Calendar' ? `MEETING: ${l.task}` : [l.ticket_id, l.task].filter(Boolean).join(' '), project: l.project, hours: Number(l.actual_hours) || 0 })));
  const study = !isLive && isStudySession(s);
  const box = el('details', { class: `session-group${isLive ? ' live' : ''}${study ? ' study' : ''}`, id: `log-${s.session_id}`, open: state.openSessions.has(s.session_id) || null },
    el('summary', { class: 'log-head' },
      el('strong', {}, `${study ? `${STUDY_LABEL} session` : 'Session'}, ${parseIso(s.date) ? parseIso(s.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : s.date}`),
      el('span', {}, [when, `${hours} h`, plural(entries.length, 'entry'), s.status === 'Needs review' ? 'needs review' : ''].filter(Boolean).join(', '))),
    projects.length ? el('div', { class: 'type-chips' }, projects.map((p) => el('span', { class: 'type-chip' }, projectName(p)))) : null,
    // Session summary: her own recap, then everything covered in the session by project
    ownRecap(s.recap) || covered ? el('div', { class: 'session-summary' },
      ownRecap(s.recap) ? el('p', { class: 'recap' }, s.recap) : null,
      covered ? el('div', {}, el('span', { class: 'field-label' }, study ? 'Covered in this study session' : 'Covered in this session'), el('ul', { class: 'covered' }, covered.split('\n').map((line) => el('li', {}, line)))) : null) : null,
    el('div', { class: 'card-actions' },
      s.timesheet_line ? copyButton(() => s.timesheet_line, 'Copy timesheet snippet') : null,
      isLive ? el('button', { type: 'button', class: 'link', onclick: () => openEndSession(s) }, 'End session')
        : el('button', { type: 'button', class: 'link', onclick: () => openEndSession(s, true) }, 'Review session details'),
      isLive ? null : armButton('Delete session', 'Delete session? Its tasks stay in the Log. Click again', () => deleteSession(s))),
    entries.length ? el('ol', { class: 'log-list nested' }, entries.map((l) => logItem(l, false)))
      : el('p', { class: 'meter-empty' }, 'Nothing checked off in this session yet.'));
  box.addEventListener('toggle', () => { if (box.open) state.openSessions.add(s.session_id); else state.openSessions.delete(s.session_id); });
  return el('li', {}, box);
}
// Entries outside a session: a collapsed "Meeting, Wed, Nov 25" or "Task, Wed, Nov 25" row that opens to the entry
function looseGroup(l) {
  state.openSessions = state.openSessions || new Set();
  const meeting = l.source === 'Calendar';
  const study = !meeting && isEduLog(l);
  const at = stampOf(l.completed_at);
  const day = parseIso(at.slice(0, 10));
  const title = meeting ? `MEETING: ${l.task}` : [l.ticket_id, l.task].filter(Boolean).join(' ');
  const box = el('details', { class: `session-group loose${study ? ' study' : ''}`, id: `log-${l.log_id}`, open: state.openSessions.has(l.log_id) || null },
    el('summary', { class: 'log-head' },
      el('strong', {}, `${meeting ? 'Meeting' : study ? STUDY_LABEL : l.source === 'Timesheet' ? 'Timesheet' : 'Task'}, ${day ? day.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : l.completed_at}`),
      el('span', { class: 'loose-title' }, [title, at && at.slice(11) !== '00:00' ? clock(at.slice(11)) : '', l.actual_hours !== '' && l.actual_hours !== undefined ? `${l.actual_hours} h` : ''].filter(Boolean).join(', '))),
    el('ol', { class: 'log-list nested' }, logItem(l, true)));
  box.addEventListener('toggle', () => { if (box.open) state.openSessions.add(l.log_id); else state.openSessions.delete(l.log_id); });
  return el('li', {}, box);
}
// A link like #log/S-012 or #log/L-031 opens the Log with just that session, meeting or task opened
function focusLogItem(id) {
  if (!id || state.focusedLog === id) return;
  state.focusedLog = id;
  state.openSessions = new Set([id]);
  renderLog();
  const node = document.getElementById(`log-${id}`);
  if (node) setTimeout(() => node.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
}
function renderLog() {
  const d = state.data;
  const projects = sortProjects(d.projects.filter((p) => d.log.some((l) => l.project === p.project_id)));
  $('log-filters').replaceChildren(field('Project', el('select', { onchange: (e) => { state.logProject = e.target.value; render(); } },
    [['', 'All projects'], ...projects.map((p) => [p.project_id, p.display_name])].map(([v, l]) => el('option', { value: v, selected: state.logProject === v }, l)))));
  const match = (l) => !state.logProject || l.project === state.logProject;
  const live = liveSession();
  const claimed = new Set();
  const items = [];
  for (const s of mySessions()) {
    const isLive = live && s.session_id === live.session_id;
    const entries = (isLive ? sessionLog(s) : d.log.filter((l) => l.session_id === s.session_id))
      .sort((a, b) => stampOf(b.completed_at).localeCompare(stampOf(a.completed_at)));
    entries.forEach((l) => claimed.add(l.log_id));
    const shown = entries.filter(match);
    if (state.logProject && !shown.length) continue;
    const at = isLive ? '9999' : `${s.date} ${String(s.end || s.start || '').padStart(5, '0')}`;
    items.push({ at, node: sessionGroup(s, shown, isLive), id: s.session_id, h: isLive ? round2(sessionMinutes(s) / 60) : (Number(s.hours) || 0) });
  }
  for (const l of d.log) {
    if (claimed.has(l.log_id) || !match(l)) continue;
    items.push({ at: stampOf(l.completed_at), node: looseGroup(l), id: l.log_id, h: Number(l.actual_hours) || 0 });
  }
  items.sort((a, b) => b.at.localeCompare(a.at));
  // Grouped by week (Sunday to Saturday). This month's weeks show; this week is open, the rest fold up.
  // Older weeks wait behind "Show all history", each folded until opened
  const weeks = [];
  for (const i of items) {
    const day = i.at === '9999' ? todayIso() : i.at.slice(0, 10);
    const wk = toIso(day) ? mondayOf(day) : '';
    let g = weeks[weeks.length - 1];
    if (!g || g.wk !== wk) { g = { wk, items: [] }; weeks.push(g); }
    g.items.push(i);
  }
  const thisWeek = mondayOf(todayIso());
  const monthStart = `${todayIso().slice(0, 7)}-01`;
  const recent = (g) => !g.wk || g.wk >= thisWeek || addDays(g.wk, 6) >= monthStart;
  state.logWeeks = state.logWeeks || {};
  // A link to one entry opens its week (and the history, if it's older)
  if (state.focusedLog) {
    const g = weeks.find((x) => x.items.some((i) => i.id === state.focusedLog));
    if (g) { state.logWeeks[g.wk] = true; if (!recent(g)) state.logAll = true; }
  }
  const weekBox = (g) => {
    const open = state.logWeeks[g.wk] !== undefined ? state.logWeeks[g.wk] : g.wk === thisWeek;
    const total = round2(g.items.reduce((t, i) => t + i.h, 0));
    const box = el('details', { class: 'log-week', open: open || null },
      el('summary', { class: 'week-head' }, el('span', { class: 'fold-caret', 'aria-hidden': 'true' }, '▸'),
        g.wk ? `Week of ${shortDate(g.wk)}` : 'No date', el('span', { class: 'week-head-sum' }, `${plural(g.items.length, 'entry')}${total ? `, ${fmtMins(total * 60)}` : ''}`)),
      el('ol', { class: 'log-list' }, g.items.map((i) => i.node)));
    box.addEventListener('toggle', () => { state.logWeeks[g.wk] = box.open; });
    return box;
  };
  const shownWeeks = weeks.filter(recent);
  const older = weeks.filter((g) => !recent(g));
  if (!items.length) {
    $('log-list').replaceChildren(el('p', { class: 'meter-empty' }, 'Checked-off tasks and sessions show up here, newest first.'));
    return;
  }
  $('log-list').replaceChildren(...[
    ...shownWeeks.map(weekBox),
    older.length ? el('button', { type: 'button', class: 'link log-history-btn', 'aria-expanded': String(!!state.logAll),
      onclick: () => { state.logAll = !state.logAll; renderLog(); } }, state.logAll ? 'Hide older history' : `Show all history (${plural(older.length, 'more week')})`) : null,
    ...(state.logAll ? older.map(weekBox) : []),
  ].filter(Boolean));
}

// ---------- dialogs ----------
function field(label, input, hint) {
  return el('label', { class: 'field' }, el('span', { class: 'field-label' }, label), input, hint ? el('span', { class: 'field-hint' }, hint) : null);
}
function select(name, options, value) {
  return el('select', { name }, options.map(([v, l]) => el('option', { value: v, selected: String(v) === String(value ?? '') }, l)));
}
function showDialog(title, formKids, onSave, saveLabel, after, extraButtons = []) {
  const dlg = $('dialog');
  const err = el('p', { class: 'form-error', role: 'alert' });
  const form = el('form', { method: 'dialog', class: 'form' },
    el('h2', {}, title), ...formKids, err,
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'secondary', onclick: () => dlg.close() }, 'Cancel'),
      extraButtons.map((b) => el('button', { type: 'submit', class: `secondary ${b.cls || ''}`, value: b.value }, b.label)),
      el('button', { type: 'submit', class: 'primary' }, saveLabel)));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btns = form.querySelectorAll('.form-actions button[type="submit"]');
    btns.forEach((b) => { b.disabled = true; }); err.textContent = '';
    try {
      const values = Object.fromEntries(new FormData(form).entries());
      await onSave(values, form, e.submitter);
      dlg.close();
      await load();
      if (after) after();
    } catch (ex) { err.textContent = ex.message; } finally { btns.forEach((b) => { b.disabled = false; }); }
  });
  dlg.replaceChildren(form);
  dlg.showModal();
  const first = form.querySelector('input, textarea, select');
  if (first) first.focus();
  return form;
}

// Close the open dialog before opening another one (a dialog can't be opened twice)
const swapTo = (fn) => { $('dialog').close(); fn(); };
// Delete removes the task and its subtasks from the sheet (Log entries stay). Two clicks to confirm.
function deleteTaskButton(t) {
  const kids = openDescendants(t);
  const label = kids.length ? `Delete this task and its ${plural(kids.length, 'subtask')}` : 'Delete this task';
  const btn = el('button', { type: 'button', class: 'link remove delete-task' }, label);
  let armed = false;
  btn.addEventListener('click', async () => {
    if (!armed) { armed = true; btn.textContent = `${label}? Click again to confirm`; setTimeout(() => { armed = false; btn.textContent = label; }, 4000); return; }
    btn.disabled = true;
    try {
      await post('session', { action: 'ticket_delete', ticket_id: t.ticket_id });
      $('dialog').close();
      if (route().view === 'project' || location.hash.includes(t.ticket_id)) render();
      await load();
      status(`${t.ticket_id} deleted`);
    } catch (ex) { btn.disabled = false; status(`Could not delete: ${ex.message}`); }
  });
  return btn;
}

// Handing a task to someone else (or to the backlog): an optional note they see on the task,
// plus an "alert me" checkbox. Hidden, and left out of the save, while the task is assigned to me.
function handoffFields(t = {}) {
  const me = state.data.user.name;
  const label = (who) => (who ? `Note to ${who}` : 'Note for whoever picks this up');
  const lab = el('span', { class: 'field-label' }, '');
  const note = el('textarea', { name: 'handoff_note', rows: 2, placeholder: 'Optional, like a text message' }, t.handoff_note || '');
  const check = el('input', { type: 'checkbox', name: 'notify_me', value: 'yes', checked: t.notify_me === me || null });
  const box = el('div', { class: 'handoff-box' },
    el('label', { class: 'field' }, lab, note, el('span', { class: 'field-hint' }, 'Shows on the task in their top priorities')),
    el('label', { class: 'check' }, check, 'Alert me when this task has been completed'));
  box.setTo = (who) => {
    lab.textContent = label(who);
    box.hidden = who === me;
    note.disabled = box.hidden; check.disabled = box.hidden;
  };
  box.start = { note: t.handoff_note || '', notify: t.notify_me === me };
  return box;
}
// Turns the form values into what the webhook expects; only sends what changed
function handoffValues(v, box) {
  const out = {};
  if (box.hidden) { delete v.handoff_note; delete v.notify_me; return out; }
  const note = String(v.handoff_note || '').trim();
  const notify = !!v.notify_me;
  delete v.handoff_note; delete v.notify_me;
  if (note !== box.start.note) out.handoff_note = note;
  if (notify !== box.start.notify) out.notify_me = notify ? 'yes' : '';
  return out;
}
// The note left by whoever handed me this task, shown on the task
function handoffFor(t) {
  const me = state.data.user.name;
  if (!t.handoff_note || !split(t.assignee).includes(me) || t.assigned_by === me) return '';
  return `From ${t.assigned_by || t.created_by || 'a teammate'}: "${t.handoff_note}"`;
}
// Ticketing mode: changing the assignee to someone else (or Unassigned) asks for the handoff note first
function openHandoff(t, to) {
  const box = handoffFields({});
  box.setTo(to);
  showDialog(to ? `Hand ${t.ticket_id} to ${to}` : `Unassign ${t.ticket_id}`, [
    el('p', { class: 'form-sub' }, `${t.ticket_id} ${t.task}`),
    box,
  ], async (v) => {
    await post('ticket/update', { ticket_id: t.ticket_id, assignee: to, ...handoffValues(v, box) });
    status(to ? `Handed to ${to}` : 'Unassigned');
  }, to ? 'Hand it off' : 'Unassign');
  $('dialog').addEventListener('close', () => { if (state.data) render(); }, { once: true });
}

function openTask({ task, project, parent }) {
  const d = state.data;
  const t = task || {};
  const projId = t.project || project || '';
  const p = projectOf(projId) || {};
  const people = [['', 'Unassigned'], ...d.people.map((n) => [n, n])];
  const projects = [['', 'Choose a project'], ...sortProjects([...d.projects]).map((x) => [x.project_id, x.display_name])];
  const msOpts = (id) => [['', 'None'], ...d.milestones.filter((m) => m.project_id === id).map((m) => [m.milestone_id, m.milestone])];
  const parentOpts = (id) => [['', 'None (main task)'], ...d.tickets.filter((x) => x.project === id && x.ticket_id !== t.ticket_id && !x.parent_ticket).map((x) => [x.ticket_id, `${x.ticket_id} ${x.task}`])];
  const cats = el('datalist', { id: 'cat-list' }, split(p.categories).map((c) => el('option', { value: c })));
  const typeOpts = (id) => [['', `Project default (${(projectOf(id) || {}).time_type || 'Billable'})`], ...TIME_TYPES.map((x) => [x, x])];

  const kids = task ? sortSubs(subtasksOf(t)) : [];
  const parentT = t.parent_ticket ? d.tickets.find((x) => x.ticket_id === t.parent_ticket) : null;
  const relations = task ? el('div', { class: 'subtask-box' },
    parentT ? el('p', { class: 'form-sub' }, 'Subtask of ', el('button', { type: 'button', class: 'link', onclick: () => swapTo(() => openTask({ task: parentT })) }, `${parentT.ticket_id} ${parentT.task}`)) : null,
    el('strong', { class: 'subtask-count' }, kids.length ? `${plural(kids.length, 'open subtask')}` : 'No open subtasks'),
    kids.length ? el('ul', {}, kids.map((k) => el('li', {}, el('button', { type: 'button', class: 'link', onclick: () => swapTo(() => openTask({ task: k })) }, `${k.ticket_id} ${k.task}`), k.status !== 'Open' ? ` (${k.status})` : ''))) : null,
    el('button', { type: 'button', class: 'link', onclick: () => swapTo(() => openTask({ project: t.project, parent: t.ticket_id })) }, 'Add a subtask')) : null;
  const handoff = handoffFor(t);
  const hbox = handoffFields(t);
  let completeAfter = false;
  const startAssignee = t.assignee ?? (task ? '' : d.user.name);
  hbox.setTo(startAssignee);
  const form = showDialog(task ? `Edit ${t.ticket_id}` : 'New task', [
    handoff ? el('p', { class: 'task-handoff' }, handoff) : null,
    relations,
    field('Task', el('input', { name: 'task', required: true, value: t.task || '' })),
    field('Description', el('textarea', { name: 'description', rows: 2 }, t.description || '')),
    el('div', { class: 'row' },
      field('Project', select('project', projects, projId)),
      field('Category', el('input', { name: 'category', list: 'cat-list', value: t.category || '' }), 'Like Xano, Softr, G Sheets')),
    el('div', { class: 'row' },
      field('Assignee', select('assignee', people, startAssignee)),
      field('Priority', select('priority', [['High', 'High'], ['Medium', 'Medium'], ['Low', 'Low']], t.priority || 'Low')),
      field('Status', select('status', TASK_STATUSES.map((s) => [s, s]), t.status || 'Open'))),
    hbox,
    el('div', { class: 'row' },
      field('Due date', el('input', { name: 'due_date', type: 'date', value: toIso(t.due_date) })),
      el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Estimate'), timeStepper('est_hours', Number(t.est_hours) > 0 ? t.est_hours : 0.5))),
    el('div', { class: 'row' },
      field('Milestone', select('milestone_id', msOpts(projId), t.milestone_id)),
      field('Subtask of', select('parent_ticket', parentOpts(projId), t.parent_ticket || parent || ''))),
    el('div', { class: 'row' },
      field('Time type', select('time_type', typeOpts(projId), t.time_type || ''), 'Non-billable for client work that isn\'t billed, Internal for WIPP admin and setup'),
      field('Blocked by', el('input', { name: 'blocked_by', value: t.blocked_by || '' }), 'Task IDs, like T-004')),
    field('Repeats', select('repeat', [['', 'Does not repeat'], ...REPEATS.map((x) => [x, x])], t.repeat || ''),
      'Checking it off logs it and reopens it with the next due date. It stays out of Top priorities until the day before (Medium), then turns High on the due date'),
    field('Notes', el('textarea', { name: 'notes', rows: 2 }, t.notes || '')),
    cats,
    task ? deleteTaskButton(t) : null,
  ], async (v, f, submitter) => {
    // "Save and mark complete" saves the edits first, then opens the check-off popup
    completeAfter = !!(task && submitter && submitter.value === 'complete');
    const hand = handoffValues(v, hbox);
    if (task) {
      // A new note to the same person sends them a fresh notification
      const renote = hand.handoff_note && v.assignee === (t.assignee || '');
      await post('ticket/update', { ticket_id: t.ticket_id, ...v, ...hand, ...(renote ? { handoff: true } : {}) });
    } else {
      const out = await post('ticket', v);
      let newId = out.ticket_id || (out.ticket || {}).ticket_id;
      const handing = !hbox.hidden;
      if ((v.repeat || handing) && !newId) {
        await load();
        const mine = state.data.tickets.filter((x) => x.task === v.task.trim()).sort((a, b) => idNum(b.ticket_id) - idNum(a.ticket_id));
        newId = mine.length ? mine[0].ticket_id : '';
      }
      // Add Ticket only saves the basics; repeat and the handoff go in a quick follow-up update
      const extra = { ...(v.repeat ? { repeat: v.repeat } : {}), ...(handing ? { handoff: true, ...hand } : {}) };
      if (newId && Object.keys(extra).length) await post('ticket/update', { ticket_id: newId, ...extra });
    }
    status(task ? 'Task saved' : 'Task added');
  }, task ? 'Save task' : 'Add task', () => {
    const fresh = completeAfter && state.data.tickets.find((x) => x.ticket_id === t.ticket_id);
    if (fresh) openComplete(fresh);
  }, task ? [{ value: 'complete', label: 'Save and mark complete', cls: 'complete-btn' }] : []);

  form.elements.assignee.addEventListener('change', (e) => hbox.setTo(e.target.value));
  // Picking a different project refreshes its milestones, possible parent tasks and categories
  form.elements.project.addEventListener('change', (e) => {
    const id = e.target.value;
    const fill = (s, opts) => s.replaceChildren(...opts.map(([v, l]) => el('option', { value: v }, l)));
    fill(form.elements.milestone_id, msOpts(id));
    fill(form.elements.parent_ticket, parentOpts(id));
    fill(form.elements.time_type, typeOpts(id));
    $('cat-list').replaceChildren(...split((projectOf(id) || {}).categories).map((c) => el('option', { value: c })));
  });
}


// Time picker: 0, 5 and 10 minutes for quick tasks, then 15-minute steps. Saves hours to 2 decimals.
function timeStepper(name, hours) {
  let mins = hours !== undefined && hours !== '' && hours !== null ? Math.round(Number(hours) * 60) : 15;
  const hidden = el('input', { type: 'hidden', name });
  const label = el('output', { class: 'stepper-value', 'aria-live': 'polite' });
  const show = () => {
    const h = Math.floor(mins / 60); const m = mins % 60;
    label.textContent = [h ? `${h} h` : '', m || !h ? `${m} min` : ''].filter(Boolean).join(' ');
    hidden.value = String(Math.round((mins / 60) * 100) / 100);
  };
  const down = () => { mins = mins <= 15 ? Math.max(0, mins - 5) : Math.ceil(mins / 15) * 15 - 15; show(); };
  const up = () => { mins = mins < 15 ? mins + 5 : Math.floor(mins / 15) * 15 + 15; show(); };
  show();
  const wrap = el('div', { class: 'stepper' },
    el('button', { type: 'button', class: 'step-btn', 'aria-label': 'Less time', onclick: down }, '−'),
    label,
    el('button', { type: 'button', class: 'step-btn', 'aria-label': 'More time', onclick: up }, '+'),
    hidden);
  wrap.setMinutes = (m) => { mins = Math.max(0, Math.round(m)); show(); };
  return wrap;
}

// Summary box that starts as "done": clicking in clears it, leaving it empty puts "done" back
// Summary box: empty with a "done" placeholder. Left blank, it saves as "done"; anything typed saves as typed.
function doneBox() {
  return el('textarea', { name: 'what_was_done', rows: 4, placeholder: 'done' });
}
const openDescendants = (t) => subtasksOf(t).flatMap((k) => [...openDescendants(k), k]);
function openComplete(t) {
  const kids = openDescendants(t);
  const parent = t.parent_ticket ? state.data.tickets.find((x) => x.ticket_id === t.parent_ticket) : null;
  const lastSub = parent && subtasksOf(parent).every((k) => k.ticket_id === t.ticket_id);
  const repeats = REPEATS.includes(t.repeat);
  const live = liveSession();
  const me = state.data.user.name;
  const giver = t.assigned_by || t.created_by || '';
  const handoff = handoffFor(t);
  showDialog('Check off task', [
    el('p', { class: 'form-sub' }, `${t.ticket_id} ${t.task}`),
    handoff ? el('p', { class: 'task-handoff' }, handoff) : null,
    repeats ? el('p', { class: 'form-warn' }, `This repeats ${t.repeat.toLowerCase()}. Checking it off saves this check-in to the Log and moves it to ${shortDate(nextDue(t))}.`) : null,
    kids.length ? el('p', { class: 'form-warn' }, `This also checks off its ${plural(kids.length, 'open subtask')} (${kids.map((k) => k.ticket_id).join(', ')}) with the note "Done with ${t.ticket_id}" and 0 min.`) : null,
    field('Outcome or findings', doneBox(), 'Leave blank to save it as "done"'),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Estimated time spent on task'), timeStepper('actual_hours', !repeats && Number(t.actual_hours) > 0 ? t.actual_hours : (Number(t.est_hours) > 0 ? t.est_hours : 0.5))),
    giver && giver !== me ? field(`Note to ${giver} (optional)`, el('textarea', { name: 'note_to_creator', rows: 2, placeholder: 'Anything they should know' }),
      `${giver} gets a notification when you write something here${t.notify_me === giver ? ' (they asked to be alerted either way)' : ''}`) : null,
  ], async (v) => {
    const sid = live ? { session_id: live.session_id } : {};
    for (const k of kids) await post('ticket/update', { ticket_id: k.ticket_id, complete: { what_was_done: `Done with ${t.ticket_id}`, actual_hours: 0, ...sid } });
    if (!String(v.what_was_done || '').trim()) v.what_was_done = 'done';
    const out = await post('ticket/update', { ticket_id: t.ticket_id, complete: { ...v, ...sid } });
    status(out.reopened ? `Logged. Next one is due ${shortDate(out.reopened)}` : 'Checked off and saved to the log');
  }, 'Check off', lastSub ? () => openParentPrompt(parent.ticket_id) : null);
}

// After the last subtask is checked off, offer to check off its parent
function openParentPrompt(id) {
  const parent = state.data.tickets.find((x) => x.ticket_id === id);
  if (!parent) return;
  const dlg = $('dialog');
  dlg.replaceChildren(el('div', { class: 'form' },
    el('h2', {}, 'All subtasks complete'),
    el('p', {}, `Every subtask of ${parent.ticket_id} ${parent.task} is done. Mark it complete too?`),
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'secondary', onclick: () => dlg.close() }, 'Not yet'),
      el('button', { type: 'button', class: 'primary', onclick: () => { dlg.close(); openComplete(parent); } }, 'Check off parent'))));
  dlg.showModal();
}

// Edit a checked-off Log entry: summary, time spent and time type
function openLogEdit(l) {
  const p = projectOf(l.project) || {};
  const loose = !l.ticket_id;
  const removable = l.completed_by === state.data.user.name;
  showDialog('Edit log entry', [
    loose ? field('What was it', el('input', { name: 'task', value: l.task || '' }))
      : el('p', { class: 'form-sub' }, [l.ticket_id, l.task].filter(Boolean).join(' ')),
    loose ? field('Project', select('project', [...sortProjects([...state.data.projects]).map((x) => [x.project_id, x.display_name]),
      ...state.data.clients.map((c) => [c.client, `${c.client} (no project)`])], l.project),
      l.source === 'Calendar' ? 'Pick the client itself for a meeting that covers several of its projects' : null) : null,
    removable ? armButton('Remove this entry', l.ticket_id && l.source !== 'Partial' ? 'Remove? The task stays closed. Click again' : 'Remove? Click again', () => deleteLogEntry(l)) : null,
    // Meetings get a short description (who and what it's about) plus a separate findings box for bullets or a summary
    l.source === 'Calendar'
      ? [field('Description', el('input', { name: 'what_was_done', value: l.what_was_done || '' }), 'Who it was with and what it was about'),
        field('Meeting findings and outcome', el('textarea', { name: 'what_changed', rows: 8, placeholder: 'Paste bullets or a summary' }, l.what_changed || ''))]
      : field('Outcome or findings', el('textarea', { name: 'what_was_done', rows: 4 }, l.what_was_done || '')),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Time spent'), timeStepper('actual_hours', l.actual_hours === '' ? 0 : l.actual_hours)),
    field('Time type', select('time_type', [['', `Project default (${p.time_type || 'Billable'})`], ...TIME_TYPES.map((x) => [x, x])], l.time_type || '')),
  ], async (v) => {
    await post('session', { action: 'log_edit', log_id: l.log_id, ...v });
    if (l.ticket_id) await post('ticket/update', { ticket_id: l.ticket_id, actual_hours: v.actual_hours }).catch(() => {});
    status('Log entry saved');
  }, 'Save entry');
}

// Small in-page confirm (browser confirm boxes are avoided); second click within 4 seconds confirms
function confirmInline(msg) {
  const now = Date.now();
  if (state.confirmMsg === msg && now - state.confirmAt < 4000) { state.confirmMsg = ''; return true; }
  state.confirmMsg = msg; state.confirmAt = now;
  status(`${msg} Click again to confirm`);
  return false;
}

// Named links: a nickname plus the URL, one row each. The first row is the project folder.
function linkEditor(text) {
  const existing = parseLinks(text);
  const list = el('div', { class: 'link-rows' });
  const addRow = (l = {}, placeholder = 'Link name') => list.append(el('div', { class: 'row link-row' },
    el('input', { 'data-k': 'name', name: 'link_name', placeholder, value: l.name && l.name !== l.url ? l.name : '', 'aria-label': 'Link name' }),
    el('input', { 'data-k': 'url', name: 'link_url', type: 'url', placeholder: 'https://', value: l.url || '', 'aria-label': 'Link URL' })));
  if (existing.length) existing.forEach((l) => addRow(l)); else addRow({}, 'Project folder');
  return el('fieldset', { class: 'field' }, el('legend', { class: 'field-label' }, 'Links'),
    el('span', { class: 'field-hint' }, 'Give each link a short name, like L\'GATO project folder or Master documentation'),
    list,
    el('button', { type: 'button', class: 'link', onclick: () => addRow() }, 'Add another link'));
}

function openProject(p) {
  const d = state.data;
  const x = p || {};
  const memberSet = new Set(split(x.members));
  // Who from the client is involved: checkboxes from the client's contacts, following the Client picker
  const picked = new Set(split(x.client_contacts));
  const clientPeople = el('fieldset', { class: 'field members' });
  const drawClientPeople = (code) => {
    const people = contactsOf(d.clients.find((c) => c.client === code));
    clientPeople.replaceChildren(el('legend', { class: 'field-label' }, `${code || 'Client'} contacts`),
      ...(people.length ? people.map((cp) => el('label', { class: 'check', title: [cp.role, cp.email].filter(Boolean).join(' · ') },
        el('input', { type: 'checkbox', name: 'cc', value: cp.name, checked: picked.has(cp.name) || null }), cp.name, cp.role ? el('span', { class: 'field-hint' }, ` ${cp.role}`) : null))
        : [el('span', { class: 'field-hint' }, 'No contacts saved for this client yet (add them on its client card)')]));
  };
  drawClientPeople(x.client || (d.clients[0] || {}).client);
  const pform = showDialog(p ? `Edit ${x.display_name}` : 'New project', [
    el('div', { class: 'row' },
      field('Client', select('client', d.clients.map((c) => [c.client, c.client]), x.client || '')),
      field('Project name', el('input', { name: 'project', required: true, value: x.project || '' }))),
    el('div', { class: 'row' },
      field('Status', select('status', PROJECT_STATUSES.map((s) => [s, s]), x.status || 'Active')),
      field('Owner', select('owner', d.people.map((n) => [n, n]), x.owner || d.user.name))),
    field('Time type', select('time_type', TIME_TYPES.map((t) => [t, t]), x.time_type || 'Billable'),
      'Default for this project\'s tasks. Any task can switch to another type'),
    el('fieldset', { class: 'field members' }, el('legend', { class: 'field-label' }, 'WIPP Data'),
      d.people.map((n) => el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'm', value: n, checked: p ? memberSet.has(n) : n === d.user.name }), n))),
    clientPeople,
    field('Tools', el('input', { name: 'tools', value: x.tools || '' }), 'Comma separated, like n8n, G Sheets, Claude TBD'),
    field('Categories', el('input', { name: 'categories', value: x.categories || '' }), 'Parts tasks get sorted into, like Softr front end, Xano back end'),
    el('div', { class: 'row' },
      field('Start date', el('input', { name: 'start_date', type: 'date', value: toIso(x.start_date) })),
      field('End date', el('input', { name: 'end_date', type: 'date', value: toIso(x.end_date) }))),
    el('div', { class: 'row' },
      field('Estimated hours', el('input', { name: 'allocated_hours', type: 'number', min: 0, step: 0.5, value: x.allocated_hours || '' }), 'The agreed hours. Drives the Workload chart'),
      field('Weekly hours', el('input', { name: 'weekly_hours', type: 'number', min: 0, step: 0.5, value: x.weekly_hours || '' }), 'Maintenance hours a week, if any')),
    el('div', { class: 'row' },
      field('Workload shape', select('wl_shape', WL_SHAPES, projWl(x).shape), 'How the hours ahead spread to the end date'),
      field('Color', el('input', { name: 'wl_color', type: 'color', value: p ? projColor(x) : WL_COLORS[state.data.projects.length % WL_COLORS.length] }), 'Used in Workload and the month view')),
    field('Notes', el('textarea', { name: 'notes', rows: 2 }, x.notes || '')),
    linkEditor(x.links),
  ], async (v, form) => {
    const links = [...form.querySelectorAll('.link-row')].map((r) => {
      const name = r.querySelector('[data-k="name"]').value.trim().replace(/\|/g, '-');
      const url = r.querySelector('[data-k="url"]').value.trim();
      return url ? `${name || url} | ${url}` : '';
    }).filter(Boolean).join('\n');
    v.links = links;
    delete v.link_name; delete v.link_url;
    const members = [...form.querySelectorAll('input[name="m"]:checked')].map((i) => i.value).join(', ');
    const clientContacts = [...form.querySelectorAll('input[name="cc"]:checked')].map((i) => i.value).join(', ');
    delete v.m; delete v.cc;
    const wl = projWl(x);
    const color = v.wl_color && (!p || v.wl_color.toLowerCase() !== projColor(x).toLowerCase() || wl.color) ? v.wl_color : '';
    v.workload = JSON.stringify({ ...(color ? { color } : {}), shape: v.wl_shape || 'even', ...(wl.split ? { split: wl.split } : {}) });
    delete v.wl_shape; delete v.wl_color;
    await post('project', { ...(p ? { project_id: x.project_id } : {}), ...v, members, client_contacts: clientContacts });
    status(p ? 'Project saved' : 'Project added');
  }, p ? 'Save project' : 'Add project');
  const pick = pform.querySelector('select[name="client"]');
  if (pick) pick.addEventListener('change', () => drawClientPeople(pick.value));
}

// ---------- sessions ----------
const pad2 = (n) => String(n).padStart(2, '0');
const nowHM = () => { const d = new Date(); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const hmToMin = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
function clock(t) {
  const m = hmToMin(t);
  if (m === null) return t || '';
  const h = Math.floor(m / 60) % 24;
  return `${h % 12 || 12}:${pad2(m % 60)} ${h < 12 ? 'AM' : 'PM'}`;
}
const fmtMins = (mins) => { const h = Math.floor(mins / 60); const m = Math.round(mins % 60); return [h ? `${h} h` : '', m || !h ? `${m} min` : ''].filter(Boolean).join(' '); };
const round2 = (n) => Math.round(n * 100) / 100;
function roundHalfHour(t) {
  const m = hmToMin(t);
  if (m === null) return t || '';
  const h = Math.floor(m / 60); const mm = m % 60;
  const out = mm <= 15 ? h * 60 : mm <= 44 ? h * 60 + 30 : (h + 1) * 60;
  return `${pad2(Math.floor(out / 60) % 24)}:${pad2(out % 60)}`;
}
// "yyyy-MM-dd HH:mm" (how the webhooks stamp times) as a local Date
const stampDate = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || '')); return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) : null; };

// The webhook returns everyone's sessions; these are the signed-in person's
const sessionsOf = (person) => (state.data.sessions || []).filter((s) => !s.person || s.person === person);
const mySessions = () => sessionsOf(state.data.user.name);
const liveSession = () => mySessions().find((s) => s.status === 'Open' || s.status === 'Paused') || null;
const reviewSessions = () => mySessions().filter((s) => s.status === 'Needs review');
// Log rows that belong to a session: tagged with it, or checked off after it started and not tagged yet.
// Calendar meetings stay their own Log entries and never fold into a session
function sessionLog(s) {
  if (!s) return [];
  const since = `${s.date} ${s.start}`;
  return state.data.log.filter((l) => l.session_id === s.session_id
    || (!l.session_id && !['Calendar', 'Removed'].includes(l.source) && l.completed_by === state.data.user.name
      && String(l.completed_at || '') >= since && logDay(l) === s.date
      // A finished session only claims what was checked off before it ended; the rest of the day is offered unticked
      && (!s.end || s.status === 'Open' || s.status === 'Paused' || String(l.completed_at || '') <= `${s.date} ${String(s.end).slice(0, 5)}`)));
}
// Tasks planned on earlier days (in blocks that never became a session) that are still open:
// offered in a session close-out in case they actually got finished. Unticked ones are left for Regenerate to move
function staleOpenTasks(s) {
  if (typeof gpIds !== 'function') return [];
  const day = s.date || todayIso();
  const seen = new Set();
  const out = [];
  for (const g of Object.values(state.gp || {})) {
    for (const b of (g.blocks || [])) {
      if (b.session_id || !(b.date < day)) continue;
      for (const id of gpIds(b)) {
        const t = gpTicket(id);
        if (!t || t.status === 'Done' || seen.has(id) || gpDoneLog(id, b)) continue;
        seen.add(id);
        out.push({ t, date: b.date });
      }
    }
  }
  return out.sort((x, y) => x.date.localeCompare(y.date));
}
// Tasks checked off the same day but outside the session's hours and not in any session: offered unticked to link in
function sameDayLoose(s, have) {
  const ids = new Set(have.map((l) => l.log_id));
  return state.data.log.filter((l) => !l.session_id && !ids.has(l.log_id) && l.completed_by === state.data.user.name
    && ['Task', 'Partial', ''].includes(l.source || '') && (l.ticket_id || l.source) && logDay(l) === s.date);
}
function sessionMinutes(s) {
  const start = stampDate(`${s.date} ${s.start}`);
  if (!start) return 0;
  const until = s.status === 'Paused' ? (stampDate(s.paused_at) || new Date()) : new Date();
  return Math.max(0, Math.round((until - start) / 60000) - (Number(s.break_minutes) || 0));
}

// ---------- notifications ----------
// Shown above the session bar: completions, handoffs and blockers cleared. Dismiss marks them read.
async function dismissNotifs(ids) {
  ids.forEach((id) => state.dismissed.add(id));
  state.data.notifications = state.data.notifications.filter((n) => !ids.includes(n.notif_id));
  renderNotifs();
  try { await post('session', { action: 'notif_read', ids }); } catch (ex) { status(`Could not dismiss: ${ex.message}`); }
}
function renderNotifs() {
  const bar = $('notif-bar');
  const list = (state.data && state.data.notifications) || [];
  bar.hidden = !list.length;
  if (!list.length) { bar.replaceChildren(); return; }
  const canAsk = 'Notification' in window && Notification.permission === 'default';
  bar.replaceChildren(
    el('ul', { class: 'notif-list' }, list.map((n) => {
      const t = state.data.tickets.find((x) => x.ticket_id === n.ticket_id);
      return el('li', { class: 'notif', 'data-kind': n.kind || '' },
        el('span', { class: 'notif-text' }, n.message),
        el('span', { class: 'notif-when' }, shortStamp(n.created_at)),
        t ? el('button', { type: 'button', class: 'link', onclick: () => openTask({ task: t }) }, 'Open task') : null,
        el('button', { type: 'button', class: 'link', onclick: () => dismissNotifs([n.notif_id]) }, 'Dismiss'));
    })),
    el('div', { class: 'notif-actions' },
      canAsk ? el('button', { type: 'button', class: 'link', onclick: async () => { await Notification.requestPermission(); renderNotifs(); } }, 'Get desktop alerts') : null,
      list.length > 1 ? el('button', { type: 'button', class: 'link', onclick: () => dismissNotifs(list.map((n) => n.notif_id)) }, 'Dismiss all') : null));
}
const shortStamp = (s) => { const d = stampDate(s); return d ? d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : (s || ''); };
// A browser alert for notifications that arrived since the last refresh (only if alerts are allowed)
function alertNew(list) {
  const fresh = list.filter((n) => !state.seenNotifs.has(n.notif_id));
  const first = !state.notifsPrimed;
  list.forEach((n) => state.seenNotifs.add(n.notif_id));
  state.notifsPrimed = true;
  if (first || !fresh.length || !('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification('WIPP dashboard', { body: fresh.length === 1 ? fresh[0].message : `${fresh.length} new updates`, tag: 'wipp-dashboard' }); } catch (e) { /* some browsers only allow this from a service worker */ }
}
// Quiet refresh every 3 minutes while the page is open, unless a popup is open or something is being typed
const POLL_MS = 3 * 60 * 1000;
function busy() {
  const a = document.activeElement;
  return $('dialog').open || (a && ['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName));
}
function poll() {
  if (!state.data || document.visibilityState !== 'visible' || busy()) return;
  if (Date.now() - (state.loadedAt || 0) < POLL_MS - 5000) return;
  load(true, true);
}

// The planned block a running session belongs to: the block on that day whose time overlaps the session so far
// (a timer started anywhere inside a planned block links to it). Loads that week's plan once if it isn't yet
function ensurePlan(date) {
  if (typeof gpOpenBlocksOn !== 'function' || typeof gpLoad !== 'function') return Promise.resolve();
  if (gpOpenBlocksOn(date) !== null) return Promise.resolve();
  state.planLoads = state.planLoads || {};
  const ws = mondayOf(date);
  if (!state.planLoads[ws]) state.planLoads[ws] = gpLoad(ws).catch(() => {}).finally(() => { renderSessionBar(); });
  return state.planLoads[ws];
}
function sessionBlock(s) {
  if (!s || typeof gpOpenBlocksOn !== 'function') return undefined;
  const list = gpOpenBlocksOn(s.date || todayIso());
  if (list === null) return undefined; // plan not loaded yet
  const a = hmToMin(String(s.start).slice(0, 5));
  const b = Math.max(a + 1, s.end ? hmToMin(String(s.end).slice(0, 5)) : hmToMin(nowHM()));
  return list.find((x) => hmToMin(x.start) < b && (x.end === '24:00' ? 1440 : hmToMin(x.end)) > a) || null;
}
function renderSessionBar() {
  if (!state.data) return;
  const s = liveSession();
  const review = reviewSessions();
  $('session-btn').hidden = !!s;
  const bar = $('session-bar');
  const parts = [];
  if (s) {
    const paused = s.status === 'Paused';
    const done = sessionLog(s).filter((l) => l.ticket_id).length;
    parts.push(el('div', { class: `session-now${paused ? ' paused' : ''}` },
      el('span', { class: 'session-dot', 'aria-hidden': 'true' }),
      el('span', {}, paused ? `Paused at ${clock(String(s.paused_at).slice(11))}` : `Working since ${clock(s.start)}`),
      el('button', { type: 'button', class: 'link session-edit', title: 'Change when this session started', onclick: () => openAdjustStart(s) }, 'Edit start'),
      el('strong', {}, fmtMins(sessionMinutes(s))),
      (() => {
        const blk = sessionBlock(s);
        if (blk === undefined) { ensurePlan(s.date || todayIso()); return null; }
        return el('span', { class: `session-plan${blk ? '' : ' none'}`, title: blk ? 'The close-out pulls in this block\'s tasks; Edit start can snap to it' : 'No planned block overlaps this session yet' },
          blk ? `Planned block ${clock(blk.start)} to ${clock(blk.end)}` : 'Pop-up session, no planned block');
      })(),
      done ? el('span', { class: 'session-count' }, `${plural(done, 'task')} checked off`) : null,
      el('span', { class: 'session-actions' },
        paused
          ? el('button', { type: 'button', class: 'top-btn', onclick: () => sessionAction('resume') }, 'Resume')
          : el('button', { type: 'button', class: 'top-btn', onclick: () => openPause() }, 'Pause'),
        el('button', { type: 'button', class: 'top-btn solid', onclick: async () => { await ensurePlan(s.date || todayIso()); openEndSession(s); } }, 'End session'))));
  }
  if (review.length) {
    parts.push(el('div', { class: 'session-review' },
      `${plural(review.length, 'session')} saved for review`,
      el('button', { type: 'button', class: 'link', onclick: () => openEndSession(review[0], true) }, `Review ${shortDate(review[0].date)}`)));
  }
  bar.hidden = !parts.length;
  bar.replaceChildren(el('div', { class: 'session-inner' }, parts));
}

// Started the timer late: move the running session's start, or snap it to a planned block's start
function openAdjustStart(s) {
  const start = el('input', { type: 'time', name: 'start', value: String(s.start).slice(0, 5), required: true });
  const snaps = el('div', { class: 'snap-row' });
  const toM = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const nowM = () => new Date().getHours() * 60 + new Date().getMinutes();
  const fill = () => {
    const blocks = typeof gpOpenBlocksOn === 'function' ? gpOpenBlocksOn(s.date) : null;
    if (!blocks) return false;
    // Blocks that have already started today, most recent first
    const pick = blocks.filter((b) => toM(b.start) <= nowM() && b.start !== String(s.start).slice(0, 5))
      .sort((a, b) => toM(b.start) - toM(a.start)).slice(0, 3);
    snaps.replaceChildren(...pick.map((b) => el('button', { type: 'button', class: 'top-btn snap-btn',
      onclick: () => { start.value = b.start; } }, `Snap to planned start (${clock(b.start)})`)));
    return true;
  };
  if (!fill() && typeof gpLoad === 'function') gpLoad(mondayOf(s.date)).then(fill).catch(() => {});
  showDialog('Edit session start', [
    field('Started at', start, 'The timer counts from this time. Breaks stay as they are.'),
    snaps,
  ], async (v) => {
    if (s.date === todayIso() && toM(v.start) > nowM()) throw new Error('Start can\'t be later than now');
    await post('session', { action: 'adjust_start', start: v.start });
    status('Session start updated');
    setTimeout(() => status(''), 1500);
  }, 'Save start');
}

async function sessionAction(action) {
  try {
    status(action === 'start' ? 'Starting session…' : 'Saving…');
    await post('session', { action });
    await load();
    status(action === 'start' ? 'Session started' : action === 'pause' ? 'Session paused' : 'Session resumed');
    setTimeout(() => status(''), 1500);
  } catch (ex) { status(`Could not save: ${ex.message}`); }
}

// Pause now, and optionally get a reminder to come back after 15, 30 or 60 minutes
function openPause() {
  const dlg = $('dialog');
  const pick = (mins) => async () => {
    dlg.close();
    await sessionAction('pause');
    if (mins) {
      clearTimeout(state.pauseTimer);
      state.pauseTimer = setTimeout(() => {
        status('Break is up. Press Resume when you are back.');
        try { if (window.Notification && Notification.permission === 'granted') new Notification('Break is up', { body: 'Resume your session when you are back.' }); } catch (e) { /* no notifications here */ }
      }, mins * 60000);
      try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* ignore */ }
    }
  };
  dlg.replaceChildren(el('div', { class: 'form' },
    el('h2', {}, 'Pause session'),
    el('p', { class: 'form-sub' }, 'Paused time comes off the session hours.'),
    el('div', { class: 'pause-picks' },
      [15, 30, 60].map((m) => el('button', { type: 'button', class: 'secondary', onclick: pick(m) }, `${m} min`)),
      el('button', { type: 'button', class: 'secondary', onclick: pick(0) }, 'Until I resume')),
    el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'secondary', onclick: () => dlg.close() }, 'Cancel'))));
  dlg.showModal();
}

const clientCode = (projectId) => (projectOf(projectId) || {}).client || (clientById(projectId) || {}).client || 'WIPP';
const typeOf = (l) => l.time_type
  || (l.source === 'Calendar' ? (isSecondary(projectOf(l.project) || {}) ? 'Internal' : 'Non-billable') : '') || (state.data.tickets.find((t) => t.ticket_id === l.ticket_id) || {}).time_type || (projectOf(l.project) || {}).time_type || 'Billable';

// Recap: one line per project. Timesheet line: one combined line, "CLIENT - item, item" per client, no periods.
function buildRecap(items) {
  const byProject = new Map();
  for (const it of items) {
    if (!it.task) continue;
    const k = it.project || '';
    if (!byProject.has(k)) byProject.set(k, []);
    byProject.get(k).push(it.task + (it.hours ? ` (${fmtMins(it.hours * 60)})` : ''));
  }
  return [...byProject].map(([p, list]) => `${p ? projectName(p) : 'No project'}: ${list.join(', ')}`).join('\n');
}
// Task titles start with an action verb ("Build ..."); recaps and timesheet lines read in past tense ("Built ...")
const PAST = { build: 'built', set: 'set', split: 'split', send: 'sent', run: 'ran', make: 'made', write: 'wrote', get: 'got', keep: 'kept',
  find: 'found', hide: 'hid', put: 'put', read: 'read', take: 'took', give: 'gave', lead: 'led', meet: 'met', pay: 'paid', prep: 'prepped',
  map: 'mapped', plan: 'planned', drop: 'dropped', ship: 'shipped', stop: 'stopped', swap: 'swapped', tag: 'tagged', flag: 'flagged',
  log: 'logged', sync: 'synced', redo: 'redid', rerun: 're-ran', 're-run': 're-ran', fix: 'fixed', reply: 'replied', apply: 'applied',
  copy: 'copied', verify: 'verified', identify: 'identified', clarify: 'clarified', notify: 'notified', try: 'tried', show: 'showed',
  begin: 'began', do: 'did', go: 'went', see: 'saw', think: 'thought', teach: 'taught', learn: 'learned', walk: 'walked', record: 'recorded' };
function pastVerb(v) {
  const low = v.toLowerCase();
  if (PAST[low]) return PAST[low];
  if (/ed$/.test(low)) return low;
  if (/e$/.test(low)) return `${low}d`;
  if (/[^aeiou]y$/.test(low)) return `${low.slice(0, -1)}ied`;
  return `${low}ed`;
}
// "Build a review-only queue for link-only emails (no export)" -> "Built a review-only queue for link-only emails"
function pastTense(title, { short = false } = {}) {
  let t = String(title || '').trim().replace(/[.]+$/, '');
  if (short) t = t.replace(/\s*\(.*?\)\s*/g, ' ').split(/[:;]/)[0].trim();
  const m = /^([A-Za-z-]+)(\b.*)$/.exec(t);
  if (!m) return t;
  // "Visually check", "Double check" style: adverb first, then the verb
  const adv = /^(visually|quickly|manually|double)$/i.exec(m[1]);
  if (adv) { const m2 = /^(\s+)([A-Za-z-]+)(\b.*)$/.exec(m[2]); if (m2) return `${m[1]}${m2[1]}${pastVerb(m2[2])}${m2[3]}`; }
  const verb = pastVerb(m[1]);
  return verb.charAt(0).toUpperCase() + verb.slice(1) + m[2];
}
const lowerFirst = (s) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const TIMESHEET_MAX = 170;
function buildTimesheet(items) {
  // One short line, past tense, commas only: "ICONO-LABS - Built X, split Y, mapped Z, etc"
  const real = items.filter((it) => (it.task && !/^misc\b/i.test(it.task)) || (it.kind === 'misc' && it.note));
  if (!real.length) return '';
  const byClient = new Map();
  for (const it of real) {
    const c = it.project ? clientCode(it.project) : 'WIPP';
    if (!byClient.has(c)) byClient.set(c, []);
    byClient.get(c).push(it);
  }
  const total = (list) => list.reduce((t, x) => t + (x.hours || 0), 0);
  const ranked = [...byClient].sort((a, b) => total(b[1]) - total(a[1]) || b[1].length - a[1].length);
  const [main, mainItems] = ranked[0];
  const others = [...new Set(ranked.slice(1).flatMap(([, list]) => list.map((x) => (projectOf(x.project) || {}).project || 'other')))];
  const tail = others.length ? `, and a bit of ${others.slice(0, 2).join(' and ')} work` : '';
  const names = [...mainItems].sort((a, b) => (b.hours || 0) - (a.hours || 0))
    .map((x) => (x.kind === 'misc' ? x.note : pastTense(x.task, { short: true })).replace(/[.]+/g, '').trim()).filter(Boolean);
  // Add items while the line stays short; anything that doesn't fit becomes "etc" (never cut mid-word)
  let line = `${main} - ${names[0].charAt(0).toUpperCase()}${names[0].slice(1)}`;
  let used = 1;
  for (const n of names.slice(1)) {
    const next = `${line}, ${lowerFirst(n)}`;
    if ((next + tail).length > TIMESHEET_MAX) break;
    line = next; used += 1;
  }
  if (used < names.length) line += ', etc';
  return `${line}${tail}`;
}
// Detailed recap: what got done per project (with outcomes), extras, and that day's session notes from the project notes doc
const TRIVIAL = /^(done!?|\.|yay|progress, not finished yet)$/i;
function buildDetailedRecap(items, notes = []) {
  const byProject = new Map();
  for (const it of items) {
    const isMiscNote = it.kind === 'misc' && it.note;
    if (!it.task && !isMiscNote) continue;
    if (it.kind === 'misc' && !it.note) continue;
    const k = it.project || '';
    if (!byProject.has(k)) byProject.set(k, []);
    let line;
    if (it.kind === 'task') {
      const out = String(it.what_was_done || '').trim();
      line = pastTense(it.task, { short: true }) + (out && !TRIVIAL.test(out) ? `: ${lowerFirst(out.replace(/[.]+$/, ''))}` : '');
    } else if (it.kind === 'misc') {
      line = it.note.charAt(0).toUpperCase() + it.note.slice(1);
    } else {
      line = it.task + (it.note ? `: ${it.note}` : '');
    }
    byProject.get(k).push(`• ${line.replace(/[.]+$/, '')}`);
  }
  const parts = [...byProject].map(([p, lines]) => `${p ? projectName(p) : 'No project'}\n${lines.join('\n')}`);
  for (const n of notes) parts.push(`Session notes (${n.project_name || projectName(n.project)})\n${n.lines.map((l) => `• ${l}`).join('\n')}`);
  return parts.join('\n\n');
}

// opts.entries / opts.optional: a session made from a plan block (task list given, some unpicked);
// opts.block: the plan block it belongs to; opts.project: default project for Misc
function openEndSession(s, isReview = false, opts = {}) {
  const d = state.data;
  // Work or study: a session is one or the other, and only offers tasks, check-offs, blocks and projects of its kind.
  // It comes from the pick at the top, else what's already logged in it, else the planned block it lines up with
  const rawBase = opts.entries || sessionLog(s);
  const logged = rawBase.filter((l) => l.session_id && l.source !== 'Calendar');
  const overlapBlock = (() => {
    const list = typeof gpOpenBlocksOn === 'function' ? gpOpenBlocksOn(s.date || todayIso()) : null;
    if (!list || !s.start) return null;
    const a = hmToMin(String(s.start).slice(0, 5)); const b = s.end ? hmToMin(String(s.end).slice(0, 5)) : hmToMin(nowHM());
    return list.find((x) => hmToMin(x.start) < Math.max(b, a + 1) && (x.end === '24:00' ? 1440 : hmToMin(x.end)) > a) || null;
  })();
  const study = opts.kind ? opts.kind === 'study'
    : logged.length ? logged.every(isEduLog)
    : opts.block ? gpBlockEdu(opts.block) : overlapBlock ? gpBlockEdu(overlapBlock) : false;
  const kindOk = (l) => l.source === 'Calendar' || isEduLog(l) === study;
  // Rows already saved in this session stay; anything else of the other kind isn't offered
  const base = rawBase.filter((l) => l.session_id === s.session_id && s.session_id ? true : kindOk(l));
  const loose = s.date ? sameDayLoose(s, base).filter(kindOk) : [];
  const entries = [...base, ...loose];
  const optional = new Set([...(opts.optional || []), ...loose.map((l) => l.log_id)]);
  const fromBlock = !!opts.entries;
  const picking = fromBlock || loose.length > 0;
  const isMisc = (l) => /^misc\b/i.test(String(l.task || ''));
  const tasks = entries.filter((l) => l.source !== 'Extra' && l.source !== 'Calendar');
  const extras = entries.filter((l) => (l.source === 'Extra' || l.source === 'Calendar') && !isMisc(l));
  const miscOld = entries.find((l) => l.source === 'Extra' && isMisc(l));
  const removed = [];
  const kindProjects = sortProjects([...d.projects].filter((p) => !CLOSED.includes(p.status) && isEdu(p) === study));
  const projOpts = [['', 'Choose a project'], ...kindProjects.map((p) => [p.project_id, p.display_name])];
  const defaultProject = study ? ((kindProjects[0] || {}).project_id || '') : 'P-007';
  // "Project default" says which type that is, e.g. Project default (Personal)
  const typeOptsFor = (pid) => [['', `Project default (${(projectOf(pid) || {}).time_type || 'Billable'})`], ...TIME_TYPES.map((x) => [x, x])];
  const live = !isReview && (s.status === 'Open' || s.status === 'Paused');
  const pausedExtra = s.status === 'Paused' && stampDate(s.paused_at) ? Math.round((new Date() - stampDate(s.paused_at)) / 60000) : 0;

  // A live session's times are rounded to the half hour; edit them freely before saving
  const startIn = el('input', { name: 'start', type: 'time', value: live ? roundHalfHour(s.start) : (s.start || '') });
  const endIn = el('input', { name: 'end', type: 'time', value: live ? roundHalfHour(nowHM()) : (s.end || roundHalfHour(nowHM())) });
  const brkIn = el('input', { name: 'break_minutes', type: 'number', min: 0, step: 5, value: (Number(s.break_minutes) || 0) + pausedExtra });
  const summary = el('div', { class: 'end-summary', 'aria-live': 'polite' });
  const warn = el('p', { class: 'form-warn', hidden: true });

  const taskRows = el('div', { class: 'end-rows' }, tasks.length ? tasks.map((l) => el('div', { class: `end-row${optional.has(l.log_id) ? ' optional' : ''}`, 'data-log': l.log_id },
    el('div', { class: 'end-row-head' },
      picking ? el('input', { type: 'checkbox', 'data-k': 'include', checked: !optional.has(l.log_id) || null, 'aria-label': `Include ${l.ticket_id}`,
        onchange: (e) => { e.target.closest('.end-row').classList.toggle('optional', !e.target.checked); update(); } }) : null,
      el('strong', {}, `${l.ticket_id} ${l.task}${l.source === 'Partial' ? ' (progress)' : ''}`),
      el('span', {}, `${projectName(l.project)}${picking ? `, ${shortDate(logDay(l))}` : ''}`)),
    el('textarea', { 'data-k': 'what_was_done', rows: 2, 'aria-label': `Summary for ${l.ticket_id}` }, l.what_was_done || ''),
    el('div', { class: 'row' },
      el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Time'), timeStepper(`t_${l.log_id}`, l.actual_hours === '' ? 0 : l.actual_hours)),
      field('Time type', select(`tt_${l.log_id}`, typeOptsFor(l.project), l.time_type || ''))),
  )) : [el('p', { class: 'meter-empty' }, picking ? 'No tasks were checked off in this block, and nothing else that day is waiting for a session.' : 'No tasks checked off during this session yet.')]);

  const extraRow = (x = {}, misc = false) => {
    const projSel = select('', projOpts, x.project || defaultProject);
    const typeSel = select('', typeOptsFor(x.project || defaultProject), x.time_type || '');
    projSel.setAttribute('data-k', 'project');
    typeSel.setAttribute('data-k', 'time_type');
    projSel.addEventListener('change', () => { typeSel.options[0].textContent = typeOptsFor(projSel.value)[0][1]; });
    const stepper = timeStepper(`x_${Math.random().toString(36).slice(2)}`, x.actual_hours === undefined || x.actual_hours === '' ? (misc ? 0 : 0.5) : x.actual_hours);
    const row = el('div', { class: `end-row extra${misc ? ' misc' : ''}`, 'data-log': x.log_id || '' },
      el('div', { class: 'row' },
        field(misc ? 'Misc' : 'What was it', el('input', { 'data-k': 'task', value: x.task || (misc ? 'Misc' : ''), placeholder: 'Client call, training video…' })),
        field('Project', projSel)),
      el('div', { class: 'row' },
        el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Time'), stepper),
        field('Time type', typeSel)),
      field('Note', el('input', { 'data-k': 'note', value: x.what_was_done || '',
        placeholder: misc ? 'Calls, meetings, work-related study, emails, etc. Anything that was not an explicit task' : '' })),
      x.source === 'Calendar' ? el('p', { class: 'field-hint' }, 'From your calendar') : null,
      misc ? el('p', { class: 'field-hint misc-hint' }) : el('button', { type: 'button', class: 'link remove', onclick: () => { if (x.log_id) removed.push(x.log_id); row.remove(); update(); } }, 'Remove'));
    return row;
  };
  const extraRows = el('div', { class: 'end-rows' }, extras.map((x) => extraRow(x)));

  // Misc soaks up whatever the tasks and extras don't cover, until you change it yourself
  const taskMinsByProject = {};
  tasks.forEach((l) => { taskMinsByProject[l.project] = (taskMinsByProject[l.project] || 0) + (Number(l.actual_hours) || 0); });
  const topProject = (opts.project && isEdu(projectOf(opts.project) || {}) === study ? opts.project : '')
    || Object.keys(taskMinsByProject).sort((a, b) => taskMinsByProject[b] - taskMinsByProject[a])[0] || defaultProject;
  const miscRow = extraRow(miscOld || { project: topProject }, true);
  const miscStepper = miscRow.querySelector('.stepper');
  let miscTouched = !!miscOld;
  miscStepper.addEventListener('click', (e) => { if (e.target.closest('button')) { miscTouched = true; setTimeout(update, 0); } });

  const recapBox = el('textarea', { name: 'recap', rows: 3, placeholder: 'What you worked through, decisions, what is next' }, ownRecap(s.recap) || '');
  const sheetBox = el('textarea', { name: 'timesheet_line', rows: 2 }, s.timesheet_line || '');

  const rowMins = (r, sel) => Math.round((Number(r.querySelector(sel).value) || 0) * 60);
  const collect = () => {
    const out = [];
    taskRows.querySelectorAll('.end-row').forEach((r) => {
      const inc = r.querySelector('[data-k="include"]');
      if (inc && !inc.checked) return;
      const l = tasks.find((x) => x.log_id === r.dataset.log);
      out.push({ log_id: l.log_id, task: l.task, project: l.project, kind: 'task',
        what_was_done: r.querySelector('[data-k="what_was_done"]').value,
        hours: Number(r.querySelector(`[name="t_${l.log_id}"]`).value) || 0,
        time_type: r.querySelector(`[name="tt_${l.log_id}"]`).value });
    });
    [...extraRows.querySelectorAll('.end-row'), miscRow].forEach((r) => {
      out.push({ log_id: r.dataset.log || undefined, kind: r === miscRow ? 'misc' : 'extra',
        task: r.querySelector('[data-k="task"]').value.trim(),
        project: r.querySelector('[data-k="project"]').value,
        hours: Number(r.querySelector('.stepper input[type="hidden"]').value) || 0,
        time_type: r.querySelector('[data-k="time_type"]').value,
        note: r.querySelector('[data-k="note"]').value.trim() });
    });
    return out;
  };
  const durationMins = () => {
    const a = hmToMin(startIn.value); const b = hmToMin(endIn.value);
    if (a === null || b === null) return 0;
    let span = b - a; if (span < 0) span += 1440;
    return span;
  };
  const fmtH = (mins) => `${round2(mins / 60)} h`;
  let worked = 0;
  function update() {
    const dur = durationMins();
    const brk = Number(brkIn.value) || 0;
    const items = collect();
    const taskM = Math.round(items.filter((x) => x.kind === 'task').reduce((t, x) => t + x.hours * 60, 0)
      + (typeof planPicks === 'function' ? planPicks() : []).reduce((t, x) => t + x.hours * 60, 0));
    const extraM = Math.round(items.filter((x) => x.kind === 'extra').reduce((t, x) => t + x.hours * 60, 0));
    if (!miscTouched) miscStepper.setMinutes(Math.max(0, Math.round((dur - brk - taskM - extraM) / 5) * 5));
    const miscM = rowMins(miscRow, '.stepper input[type="hidden"]');
    worked = taskM + extraM + miscM;
    const gap = dur - brk - worked;
    // One running tally, pinned while scrolling: time to fill (start to end, minus break) against what's accounted for
    const state2 = Math.abs(gap) < 3 ? 'match' : gap < 0 ? 'over' : 'short';
    summary.replaceChildren(
      el('div', {}, el('span', {}, 'Time to fill'), el('strong', {}, fmtH(dur - brk)),
        el('em', {}, brk ? `${fmtH(dur)} minus ${fmtMins(brk)} break` : `${clock(startIn.value)} to ${clock(endIn.value)}`)),
      el('div', {}, el('span', {}, 'Tasks'), el('strong', {}, fmtH(taskM))),
      el('div', {}, el('span', {}, 'Extras'), el('strong', {}, fmtH(extraM))),
      el('div', {}, el('span', {}, miscTouched ? 'Misc (set by you)' : 'Misc (auto)'), el('strong', {}, fmtH(miscM))),
      el('div', { class: `tally ${state2}` }, el('span', {}, 'Accounted for'), el('strong', {}, fmtH(worked)),
        el('em', {}, state2 === 'match' ? 'Matches the session' : state2 === 'over' ? `${fmtMins(-gap)} over` : `${fmtMins(gap)} left to fill`)));
    warn.hidden = Math.abs(gap) < 3;
    warn.textContent = gap < 0
      ? `Session task time exceeds session duration by ${fmtMins(-gap)}. Trim task times, misc or break.`
      : `${fmtMins(gap)} of the session isn't accounted for. Add it to misc or a task.`;
    miscRow.querySelector('.misc-hint').textContent = miscTouched
      ? 'You set this one. It no longer fills in on its own.'
      : 'Fills in on its own: session minus break, tasks and extras';
  }
  const rebuild = () => {
    sheetBox.value = buildTimesheet(collect());
  };
  // Recap: built from the tasks and extras, plus that day's lines under "Session notes" in each project's notes doc
  const generateRecap = async (ev) => {
    const btn = ev.target;
    const items = collect();
    const form = btn.closest('form');
    const day = (form && form.elements.date.value) || s.date || todayIso();
    const projects = [...new Set(items.map((x) => x.project).filter(Boolean))];
    btn.disabled = true; btn.textContent = 'Generating…';
    let notes = [];
    try { notes = (await post('session-notes', { date: day, projects })).notes || []; } catch (e) { status(`Couldn't read the project notes (${e.message}), so the recap uses tasks only`); }
    recapBox.value = buildDetailedRecap(items, notes);
    recapBox.rows = Math.min(16, Math.max(4, recapBox.value.split('\n').length + 1));
    btn.disabled = false; btn.textContent = 'Generate';
  };
  // Link to the game plan: the planned block this session belongs to (overlapping, or picked), with align buttons.
  // Saving with different times than the block asks once, then the block takes the session's times
  const planBox = el('div', { class: 'plan-link' });
  const planWarn = el('p', { class: 'form-warn plan-warn', hidden: true });
  let pickedBlock = opts.block || null;
  let chose = !!opts.block;
  let planConfirmed = false;
  const dateOf = () => (planBox.closest('form') ? planBox.closest('form').elements.date.value : s.date) || s.date || todayIso();
  // Only blocks of this session's kind: a work session never links to a study block, and the other way around
  const kindBlocks = (day) => { const l = typeof gpOpenBlocksOn === 'function' ? gpOpenBlocksOn(day) : null; return l && l.filter((x) => gpBlockEdu(x) === study); };
  const linkedBlock = () => {
    if (chose) return pickedBlock;
    const list = kindBlocks(dateOf());
    if (!list) return null;
    const a = hmToMin(startIn.value); const b = hmToMin(endIn.value);
    return list.find((x) => hmToMin(x.start) < b && (x.end === '24:00' ? 1440 : hmToMin(x.end)) > a) || null;
  };
  const drawPlan = () => {
    if (isReview) { planBox.replaceChildren(); return; }
    const list = kindBlocks(dateOf());
    const blk = linkedBlock();
    planConfirmed = false; planWarn.hidden = true;
    if (blk) {
      planBox.replaceChildren(...[
        el('span', {}, `Planned block: ${clock(blk.start)} to ${clock(blk.end)}`),
        el('button', { type: 'button', class: 'link', onclick: () => { startIn.value = blk.start; update(); drawPlan(); } }, 'Align start'),
        el('button', { type: 'button', class: 'link', onclick: () => { endIn.value = blk.end === '24:00' ? '23:59' : blk.end; update(); drawPlan(); } }, 'Align end'),
        !opts.block && list && list.length > 1 ? el('button', { type: 'button', class: 'link', onclick: () => { chose = true; pickedBlock = null; drawPlan(); } }, 'Not this one') : null].filter(Boolean));
    } else if (list && list.length) {
      planBox.replaceChildren(
        el('span', {}, 'This doesn\'t line up with a planned block. Link it to one?'),
        el('select', { class: 'inline-select', onchange: (e) => { chose = true; pickedBlock = list[Number(e.target.value)] || null; drawPlan(); } },
          el('option', { value: '' }, 'No, make it its own session block'),
          list.map((x, i) => el('option', { value: String(i), selected: x === pickedBlock || null }, `${clock(x.start)} to ${clock(x.end)}`))));
    } else {
      planBox.replaceChildren(...(list ? [el('span', {}, 'Nothing planned that day, so this becomes its own block in the game plan.')] : []));
    }
  };
  [startIn, endIn].forEach((i) => i.addEventListener('change', drawPlan));
  [startIn, endIn, brkIn].forEach((i) => i.addEventListener('input', update));
  taskRows.addEventListener('click', () => setTimeout(update, 0));
  extraRows.addEventListener('click', () => setTimeout(update, 0));

  // Open tasks from the plan: the ones planned in this session's block, then leftovers from earlier blocks.
  // Each can be left open, checked off now, or logged as progress (worked on, not finished: Split)
  const firstBlock = opts.block || (() => {
    const list = kindBlocks(s.date || todayIso());
    if (!list || !s.start) return null;
    const a = hmToMin(String(s.start).slice(0, 5)); const b = s.end ? hmToMin(String(s.end).slice(0, 5)) : hmToMin(nowHM());
    return list.find((x) => hmToMin(x.start) < Math.max(b, a + 1) && (x.end === '24:00' ? 1440 : hmToMin(x.end)) > a) || null;
  })();
  const haveTask = new Set(tasks.map((l) => l.ticket_id));
  const hereOpen = isReview || !firstBlock ? [] : gpIds(firstBlock).map(gpTicket)
    .filter((t) => t && t.status !== 'Done' && !gpDoneLog(t.ticket_id, firstBlock) && !haveTask.has(t.ticket_id)).map((t) => ({ t, date: firstBlock.date, here: true }));
  const stale = [...hereOpen, ...(isReview ? [] : staleOpenTasks(s).filter((x) => !hereOpen.some((h) => h.t.ticket_id === x.t.ticket_id)))]
    .filter((x) => isEduTicket(x.t) === study);
  const planRow = ({ t, date, here }) => {
    const id = t.ticket_id;
    const need = el('div', { class: 'field', hidden: true }, el('span', { class: 'field-label' }, 'Time still needed'), timeStepper(`sn_${id}`, typeof gpEst === 'function' ? gpEst(t) : 0.5));
    const part = el('div', { class: 'plan-note', hidden: true }, field('What you got done', el('input', { 'data-k': 'pnote', placeholder: 'Progress, not finished yet' })));
    const spent = timeStepper(`st_${id}`, typeof gpEst === 'function' ? gpEst(t) : (Number(t.est_hours) > 0 ? t.est_hours : 0.25));
    const mode = el('select', { class: 'inline-select', 'data-k': 'plan-mode', 'data-id': id, 'aria-label': `What happened with ${id}`,
      onchange: (e) => { part.hidden = need.hidden = e.target.value !== 'part'; spentWrap.hidden = !e.target.value; update(); } },
      el('option', { value: '' }, 'Still open'), el('option', { value: 'done' }, 'Checked off'), el('option', { value: 'part' }, 'Worked on, not finished'));
    const spentWrap = el('div', { class: 'field', hidden: true }, el('span', { class: 'field-label' }, 'Time spent'), spent);
    return el('div', { class: 'end-row stale-row plan-open-row' },
      el('div', { class: 'end-row-head' },
        el('strong', {}, `${typeof gpContinued === 'function' && gpContinued(t) ? 'Continued ' : ''}${id} ${t.task}`),
        el('span', { class: 'field-hint' }, ` ${projectName(t.project)}, ${here ? 'planned in this block' : `planned ${shortDate(date)}`}`)),
      mode, el('div', { class: 'row' }, spentWrap, need), part);
  };
  const staleBox = stale.length ? el('div', { class: 'stale-box' },
    el('h3', { class: 'end-title' }, 'Open tasks from the plan'),
    el('p', { class: 'field-hint' }, 'Finished one? Pick Checked off. Worked on it but not done? Pick "Worked on, not finished": the time spent is saved to this session as progress and the rest moves to the next block (or Tasks to place, marked Continued). Still open ones stay where they are, and Regenerate moves them'),
    stale.map(planRow)) : null;
  const planPicks = () => (staleBox ? [...staleBox.querySelectorAll('[data-k="plan-mode"]')].filter((m) => m.value).map((m) => {
    const row = m.closest('.plan-open-row');
    return { id: m.dataset.id, mode: m.value, hours: Number((row.querySelector(`[name="st_${m.dataset.id}"]`) || {}).value) || 0,
      left: Number((row.querySelector(`[name="sn_${m.dataset.id}"]`) || {}).value) || 0, note: (row.querySelector('[data-k="pnote"]') || {}).value || '' };
  }) : []);
  if (staleBox) staleBox.addEventListener('click', () => setTimeout(update, 0));

  // Switching between work and study reopens the close-out with this kind's tasks, keeping the date and times
  const kindPick = el('div', { class: 'kind-pick' }, el('span', { class: 'field-label' }, 'This was'),
    ...[['work', 'Work'], ['study', STUDY_LABEL]].map(([k, label]) => el('button', { type: 'button', class: 'chip', 'aria-pressed': String((k === 'study') === study),
      onclick: () => {
        if ((k === 'study') === study) return;
        const form = kindPick.closest('form');
        const again = { ...s, date: form ? form.elements.date.value : s.date, start: startIn.value, end: endIn.value, break_minutes: brkIn.value };
        $('dialog').close();
        openEndSession(again, isReview, { ...opts, kind: k, entries: opts.entries });
      } }, label)),
    el('span', { class: 'field-hint' }, study ? 'Only education tasks and projects show here, and it logs as a study session, apart from work hours'
      : 'Only work tasks and projects show here. Education is logged in its own study session'));
  const sKind = study ? `${STUDY_LABEL.toLowerCase()} session` : 'session';
  showDialog(isReview ? `Review ${sKind} ${shortDate(s.date)}` : fromBlock ? `Log ${sKind} ${shortDate(s.date)}` : `End ${sKind}`, [
    kindPick,
    el('div', { class: 'row' },
      field('Date', el('input', { name: 'date', type: 'date', value: s.date || todayIso() })),
      field('Start', startIn), field('End', endIn)),
    live ? el('p', { class: 'field-hint' }, 'Start and end times are rounded to the half hour') : null,
    planBox,
    planWarn,
    field('Break minutes', brkIn),
    summary,
    warn,
    el('h3', { class: 'end-title' }, 'Tasks checked off'),
    picking ? el('p', { class: 'field-hint' }, fromBlock ? 'Ticked: done in this block or checked off during its hours. Unticked: checked off the same day outside any session. Tick any that belong here'
      : 'Ticked: checked off during this session. Unticked: checked off the same day outside any session. Tick any that belong here') : null,
    taskRows,
    staleBox,
    el('div', { class: 'end-title-row' }, el('h3', { class: 'end-title' }, 'Extras'),
      el('button', { type: 'button', class: 'link', onclick: () => { extraRows.append(extraRow()); update(); } }, 'Add an extra')),
    el('p', { class: 'field-hint' }, 'Calls, meetings, videos or anything that was not a task'),
    extraRows,
    miscRow,
    el('div', { class: 'end-title-row' }, el('h3', { class: 'end-title' }, 'Session recap'),
      el('button', { type: 'button', class: 'link', onclick: generateRecap }, 'Generate')),
    field('', recapBox, 'Generate builds it from the tasks and extras above, plus that day\'s Session notes in the project notes doc. Click again to refresh it. Edit freely'),
    el('div', { class: 'end-title-row' }, el('span', { class: 'field-label' }, 'Timesheet line for Gusto'),
      el('button', { type: 'button', class: 'link', onclick: rebuild }, 'Generate')),
    field('', sheetBox, 'One short past-tense line. Copied when you save'),
  ], async (v, form, submitter) => {
    // Different times than the planned block: say so once, then the block takes the session's times
    const blk = isReview ? null : linkedBlock();
    if (blk && !planConfirmed && (v.start !== blk.start || v.end !== (blk.end === '24:00' ? '23:59' : blk.end))) {
      const longer = hmToMin(v.end) - hmToMin(v.start) > (hmToMin(blk.end === '24:00' ? '23:59' : blk.end) - hmToMin(blk.start));
      // A small pop-up right where you are: save anyway (the block takes these times) or go back up and edit
      const msg = `This session runs ${longer ? 'longer' : 'shorter'} than your planned block (${clock(blk.start)} to ${clock(blk.end)}). Save it and replace the planned block with this session?`;
      const close = () => pop.remove();
      const pop = el('div', { class: 'confirm-pop', role: 'alertdialog', 'aria-label': 'Session differs from the plan' },
        el('div', { class: 'confirm-card' },
          el('p', {}, msg),
          el('div', { class: 'confirm-actions' },
            el('button', { type: 'button', class: 'secondary', onclick: () => {
              close();
              const top = form.querySelector('input[name="start"]');
              (form.closest('dialog') || form).scrollTo({ top: 0, behavior: 'smooth' });
              if (top) setTimeout(() => top.focus({ preventScroll: true }), 300);
            } }, 'Edit session'),
            el('button', { type: 'button', class: 'primary', onclick: () => {
              close();
              planConfirmed = true;
              if (submitter) form.requestSubmit(submitter); else form.requestSubmit();
            } }, 'Save session'))));
      (form.closest('dialog') || document.body).append(pop);
      pop.querySelector('.primary').focus();
      throw new Error('');
    }
    const items = collect();
    // Open tasks from the plan: check off the finished ones, log progress on the ones worked on (Split),
    // then they join this session like any other task
    const picks = planPicks();
    if (picks.some((x) => x.mode === 'part' && !(x.hours > 0))) throw new Error('Add the time spent for each task worked on');
    const stamp = `${v.date} ${v.end}`;
    const doneIds = [];
    for (const x of picks) {
      if (x.mode === 'done') {
        await post('ticket/update', { ticket_id: x.id, complete: { what_was_done: 'done', actual_hours: x.hours || 0.25, ...(s.session_id ? { session_id: s.session_id } : {}) } });
        doneIds.push(x.id);
      } else if (x.mode === 'part') {
        const res = await post('session', { action: 'log_work', ticket_id: x.id, hours: x.hours, est_hours: x.left || 0.25, note: x.note, at: stamp, session_id: s.session_id || '' });
        const lg = ((res.result || res).log) || {};
        if (lg.log_id) items.push({ kind: 'task', log_id: lg.log_id, hours: x.hours, what_was_done: lg.what_was_done || x.note || 'Progress, not finished yet', time_type: lg.time_type || '',
          project: lg.project || (gpTicket(x.id) || {}).project || '', task: lg.task || (gpTicket(x.id) || {}).task || '' });
      }
    }
    if (doneIds.length) {
      await load();
      state.data.log.filter((l) => doneIds.includes(l.ticket_id) && l.source === 'Task' && (!l.session_id || l.session_id === s.session_id) && logDay(l) === todayIso())
        .forEach((l) => items.push({ kind: 'task', log_id: l.log_id, hours: Number(l.actual_hours) || 0, what_was_done: l.what_was_done || 'done', time_type: l.time_type || '',
          project: l.project || '', task: l.task || '' }));
    }
    const review = submitter && submitter.value === 'review';
    const misc = items.find((x) => x.kind === 'misc');
    const keepMisc = misc && misc.task && misc.hours > 0;
    if (!keepMisc && miscOld) removed.push(miscOld.log_id);
    const out = await post('session', {
      action: s.session_id ? 'end' : 'log_session', session_id: s.session_id, date: v.date, start: v.start, end: v.end,
      break_minutes: v.break_minutes, hours: round2(worked / 60),
      tasks: items.filter((x) => x.kind === 'task').map((x) => ({ log_id: x.log_id, actual_hours: x.hours, what_was_done: x.what_was_done, time_type: x.time_type })),
      extras: items.filter((x) => (x.kind === 'extra' && x.task) || (x.kind === 'misc' && keepMisc))
        .map((x) => ({ log_id: x.log_id, task: x.task, project: x.project, hours: x.hours, time_type: x.time_type, note: x.note })),
      remove_log_ids: removed, recap: v.recap, timesheet_line: v.timesheet_line, review,
    });
    // The game plan follows: the linked block (or a new one) locks in as this session
    if (!isReview && typeof gpAttachSession === 'function') gpAttachSession(v.date, blk, out.session || (out.result || {}).session);
    // Editing a saved session (from the Log or a review) moves its locked plan block too, and saves the plan
    if (isReview && typeof gpFollowSessions === 'function') {
      await load();
      for (const ws of new Set([mondayOf(s.date || v.date), mondayOf(v.date)])) await gpFollowSessions(ws);
    }
    try { await navigator.clipboard.writeText(v.timesheet_line); } catch (e) { /* clipboard blocked */ }
    status(review ? 'Saved for review later' : 'Session saved. Timesheet line copied');
    setTimeout(() => status(''), 2500);
  }, 'Save session', null, [{ label: 'Review later', value: 'review' }]);

  if (!sheetBox.value) rebuild();
  update();
  drawPlan();
  // The plan for that week may not be loaded yet (Planning tab not opened): fetch it, then show the link
  if (!isReview && typeof gpLoad === 'function' && typeof gpOpenBlocksOn === 'function' && gpOpenBlocksOn(s.date || todayIso()) === null) {
    gpLoad(mondayOf(s.date || todayIso())).then(drawPlan).catch(() => {});
  }
}

// ---------- hours ----------
const isoOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseIso = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); return m ? new Date(+m[1], m[2] - 1, +m[3]) : null; };
const addDays = (iso, n) => { const d = parseIso(iso); d.setDate(d.getDate() + n); return isoOf(d); };
// Weeks run Sunday to Saturday to match the Gusto timecard week
const mondayOf = (iso) => { const d = parseIso(iso); d.setDate(d.getDate() - d.getDay()); return isoOf(d); };
const shortDate = (iso) => { const d = parseIso(iso); return d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : iso; };
// completed_at can come back as "2026-11-21 13:05" or "11/21/2026 13:05"
const logDay = (l) => { const v = String(l.completed_at || ''); return toIso(v.slice(0, 10)) || toIso(v.split(' ')[0]) || ''; };

// Each person's hour settings live on their Team row: hours_target plus a plan
// { no_cap, framework_pct: [[label, min%, max%], ...], windows: [7 x { main, extra, order }] }
function hoursPlan(person) {
  const t = (state.data.team || []).find((p) => p.name === person) || {};
  let plan = null;
  try { plan = t.hours_plan ? JSON.parse(t.hours_plan) : null; } catch (e) { plan = null; }
  if (!plan) return null;
  const target = Number(t.hours_target) || 40;
  // Framework is percent ranges of the weekly target; older plans saved hours for a full week, so convert those
  let pct = Array.isArray(plan.framework_pct) && plan.framework_pct.length ? plan.framework_pct : null;
  if (!pct && Array.isArray(plan.framework) && plan.framework.length) {
    const full = Number(plan.full_target) || 40;
    pct = plan.framework.map(([l, lo, hi]) => [l, Math.round((Number(lo) / full) * 20) * 5, Math.round((Number(hi) / full) * 20) * 5]);
  }
  if (!pct) pct = FRAMEWORK.map(([l, , lo, hi]) => [l, lo, hi]);
  const windows = Array.isArray(plan.windows) && plan.windows.length === 7 ? plan.windows : DEFAULT_WINDOWS;
  return { target, noCap: !!plan.no_cap, frozen: 0, frameworkPct: pct, windows, raw: plan };
}
const myWindows = () => (hoursPlan(state.data.user.name) || {}).windows || DEFAULT_WINDOWS;

function weekSettings(ws, person = state.data.user.name) {
  const plan = hoursPlan(person);
  const row = (state.data.weeks || []).find((w) => (String(w.week_start).slice(0, 10) === ws || toIso(String(w.week_start)) === ws) && (w.person || '') === person);
  if (!plan) return { setUp: false, noCap: true, capacity: 0, frozen: 0, education: 0, external: 0, externalLabel: '', off: null, notes: row ? row.notes : '' };
  const wp = weekPlan(plan, ws);
  // capacity: work hours for the week. frozen: time off that week, taken out of the work hours
  return { setUp: true, noCap: plan.noCap, capacity: wp.work, frozen: Math.min(wp.work, wp.off ? wp.off.hours : 0),
    education: wp.education, external: wp.external, externalLabel: wp.externalLabel, off: wp.off, notes: row ? row.notes : '', plan };
}
// Hours by period: each period runs from its start week until the next one starts. Weeks before the first
// period (or with none set up) use the weekly target with no education or outside job
function weekPlan(plan, ws) {
  const periods = (Array.isArray(plan.raw.periods) ? plan.raw.periods : []).filter((x) => toIso(x.from))
    .map((x) => ({ ...x, _ws: mondayOf(toIso(x.from)) })).sort((a, b) => a._ws.localeCompare(b._ws));
  const cur = periods.filter((x) => x._ws <= ws).pop();
  const offRaw = (plan.raw.time_off || {})[ws];
  const off = offRaw && Number(offRaw.hours) > 0 ? { hours: Number(offRaw.hours), paid: !!offRaw.paid, note: offRaw.note || '' } : null;
  if (!cur) return { work: plan.target, education: 0, external: 0, externalLabel: '', off };
  const n = (v, d) => (v === '' || v === undefined || v === null || Number.isNaN(Number(v)) ? d : Number(v));
  return { work: n(cur.work, plan.target), education: n(cur.education, 0), external: n(cur.external, 0), externalLabel: cur.external_label || 'Outside job', off };
}

function weekData(ws, person = state.data.user.name) {
  const we = addDays(ws, 7);
  const me = person;
  const entries = state.data.log.filter((l) => l.completed_by === me && logDay(l) >= ws && logDay(l) < we)
    .map((l) => ({ ...l, _type: isEduLog(l) ? 'Education' : typeOf(l), _hours: Number(l.actual_hours) || 0, _day: logDay(l) }));
  const byType = Object.fromEntries([...TIME_TYPES, 'Education'].map((t) => [t, 0]));
  for (const e of entries) byType[e._type] = round2((byType[e._type] || 0) + e._hours);
  // total is work time only; education has its own hours
  const edu = byType.Education;
  const total = round2(entries.reduce((t, e) => t + e._hours, 0) - edu);
  const sessions = sessionsOf(person).filter((s) => s.date >= ws && s.date < we && s.status !== 'Open' && s.status !== 'Paused');
  return { entries, byType, total, edu, sessions };
}

function copyButton(getText, label = 'Copy list') {
  return el('button', { type: 'button', class: 'link', onclick: async () => {
    try { await navigator.clipboard.writeText(getText()); status('Copied'); } catch (e) { status('Copy was blocked by the browser'); }
    setTimeout(() => status(''), 1500);
  } }, label);
}

function renderHours() {
  const view = $('view-hours');
  if (!state.week) state.week = mondayOf(todayIso());
  const ws = state.week;
  const me = state.data.user.name;
  const person = state.hoursPerson && state.data.people.includes(state.hoursPerson) ? state.hoursPerson : me;
  const self = person === me;
  const set = weekSettings(ws, person);
  const capped = set.setUp && !set.noCap;
  const available = capped ? Math.max(0, set.capacity - set.frozen) : 0;
  const w = weekData(ws, person);
  const left = round2(available - w.total);
  // Planned time from this week's game plan (future blocks), by time type, shown as a hatched extension on the framework bars
  const gpWeek = (state.gp || {})[ws];
  const plannedByType = {};
  if (self && gpWeek && typeof gpPlannedByType === 'function') Object.assign(plannedByType, gpPlannedByType(ws));
  const who = self ? 'You have' : `${person} has`;

  // Week bar: logged time by type, then what's left, then frozen hours
  // What's left of the week splits into time the game plan has scheduled but isn't logged yet (darker gray)
  // and time with nothing scheduled (lighter gray). Logged time fills in with its colors as sessions lock in
  const plannedAhead = self && typeof gpPlannedOpen === 'function' ? gpPlannedOpen(ws) : 0;
  const planGray = capped ? round2(Math.min(Math.max(0, left), plannedAhead)) : 0;
  const unplanned = capped ? round2(Math.max(0, left - planGray)) : 0;
  // After work: time off (hashed, inside the work hours), then education (peach), then an outside job (hashed, tacked on)
  const showEdu = !workOnly() && (set.education > 0 || w.edu > 0);
  const eduPlanned = showEdu && self && typeof gpPlannedOpen === 'function' ? gpPlannedOpen(ws, 'edu') : 0;
  const eduLeft = round2(Math.max(0, set.education - w.edu));
  const eduPlan = round2(Math.min(eduLeft, eduPlanned));
  const segs = [...TIME_TYPES.map((t) => [t, w.byType[t]]), ...(capped ? [['Planned', planGray], ['Not planned', unplanned]] : []),
    ['Time off', capped ? set.frozen : 0],
    ...(showEdu ? [['Education', w.edu], ['Education planned', eduPlan], ['Education open', round2(eduLeft - eduPlan)]] : []),
    ['Outside job', set.external]].filter(([, h]) => h > 0);
  const STATIC_SEGS = ['Time off', 'Education planned', 'Education open', 'Outside job'];
  const segTitle = (t, h) => ({
    'Time off': `Time off: ${h} h${set.off && set.off.paid ? ', paid' : ', unpaid'}${set.off && set.off.note ? `. ${set.off.note}` : ''}`,
    'Education planned': `Education: ${h} h planned in the game plan`, 'Education open': `Education: ${h} h not planned yet`,
    'Outside job': `${set.externalLabel}: ${h} h, outside this dashboard`,
  }[t] || `${t}: ${h} h. Click to see what's in it`);
  const barTotal = segs.reduce((t, [, h]) => t + h, 0) || 1;
  const bar = el('div', { class: 'week-bar', role: 'img', 'aria-label': `${w.total} of ${available} work hours logged` },
    segs.map(([t, h]) => el(STATIC_SEGS.includes(t) ? 'div' : 'button', { ...(STATIC_SEGS.includes(t) ? {} : { type: 'button', onclick: () => openTypeBreakdown(t, ws, person) }),
      class: 'week-seg', 'data-type': t, style: `flex: ${h} 1 0`, title: segTitle(t, h) },
      (h / barTotal) > 0.07 ? el('span', {}, t === 'Outside job' ? `${set.externalLabel} ${round2(h)}` : `${round2(h)}`) : null)));
  // One line under the bar with the week's hour plan
  const planLine = set.setUp ? el('p', { class: 'field-hint week-plan-line' }, 'Allocation: ' + [
    capped ? `work ${set.capacity} h${set.frozen ? ` (${set.frozen} h off${set.off && set.off.paid ? ', paid' : ''})` : ''}` : 'work, no cap',
    showEdu ? `education ${set.education} h (${w.edu} logged)` : '',
    set.external ? `${set.externalLabel} ${set.external} h` : '',
  ].filter(Boolean).join(', ') + (set.external || (showEdu && set.education) ? `. ${round2((capped ? set.capacity : w.total) + (showEdu ? set.education : 0) + set.external)} h in all` : '')) : null;

  // Framework rows come from the person's plan (same three buckets); no-cap plans compare shares of logged time
  const planFw = set.plan ? set.plan.frameworkPct : [];
  const framework = !set.setUp ? [] : FRAMEWORK.map(([label, types, dlo, dhi, hint]) => {
    const own = planFw.find((f) => f[0] === label) || [label, dlo, dhi];
    const got = round2(types.reduce((t, x) => t + (w.byType[x] || 0), 0));
    if (!capped) {
      const share = w.total ? Math.round((got / w.total) * 100) : 0;
      return el('div', { class: 'fw-row' },
        el('div', { class: 'fw-head' }, el('strong', {}, label), el('span', {}, `${got} h, ${share}% of logged time`)),
        el('div', { class: 'fw-track' }, el('div', { class: 'fw-fill', 'data-type': types[0], style: `width: ${share}%` })),
        el('p', { class: 'field-hint' }, hint));
    }
    const lo = Number(own[1]) || 0; const hi = Number(own[2]) || 0;
    const min = round2((lo / 100) * available); const max = round2((hi / 100) * available);
    const plan = round2(types.reduce((t, x) => t + (plannedByType[x] || 0), 0));
    const note = got < min ? `${round2(min - got)} h under` : got > max ? `${round2(got - max)} h over` : 'In range';
    const top = Math.max(max * 1.25, got + plan, 1);
    return el('div', { class: 'fw-row' },
      el('div', { class: 'fw-head' }, el('strong', {}, label), el('span', {}, `${got} h of ${min} to ${max} h (${lo} to ${hi}%)`), el('span', { class: `fw-note${note === 'In range' ? ' ok' : ''}` }, note)),
      el('div', { class: 'fw-track' },
        el('div', { class: 'fw-range', style: `left: ${(min / top) * 100}%; width: ${((max - min) / top) * 100}%` }),
        plan ? el('div', { class: 'fw-plan', 'data-type': types[0], style: `left: ${(got / top) * 100}%; width: ${Math.min(100, (plan / top) * 100)}%`, title: `${plan} h planned in the game plan` }) : null,
        el('div', { class: 'fw-fill', 'data-type': types[0], style: `width: ${Math.min(100, (got / top) * 100)}%` })),
      el('p', { class: 'field-hint' }, plan ? `${hint}. Hatched: ${plan} h still planned this week` : hint));
  });

  // Day by day
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  // Each day: hours from the game plan (planned blocks, finished sessions and meetings, as they stand now)
  // and how many tasks the day holds
  const dayRow = el('div', { class: 'day-row' }, days.map((day) => {
    const h = round2(w.entries.filter((e) => e._day === day).reduce((t, e) => t + e._hours, 0));
    const sched = self && typeof gpDayScheduled === 'function' ? gpDayScheduled(ws, day) : null;
    const main = sched || h;
    const n = self && typeof gpDayTasks === 'function' ? gpDayTasks(ws, day) : null;
    // Meetings: from the calendar when the plan is loaded, otherwise the meetings already in the Log
    const planMeets = self && typeof gpDayMeetings === 'function' ? gpDayMeetings(ws, day) : null;
    const m = planMeets !== null ? planMeets : w.entries.filter((e) => e._day === day && e.source === 'Calendar').length;
    const sub = [n ? plural(n, 'task') : '', m ? `${m} ${m === 1 ? 'mtg' : 'mtgs'}` : ''].filter(Boolean).join(', ');
    return el('div', { class: `day${day === todayIso() ? ' today' : ''}` },
      el('span', { class: 'day-name' }, parseIso(day).toLocaleDateString('en-US', { weekday: 'short' })),
      el('strong', {}, main ? `${main} h` : '–'),
      sub ? el('span', { class: 'day-sess' }, sub) : null);
  }));

  // By project
  const projIds = [...new Set(w.entries.filter((e) => !(workOnly() && e._type === 'Education')).map((e) => e.project))];
  const projRows = sortProjects(projIds.map((id) => projectOf(id) || { project_id: id, display_name: id || 'No project', status: '' })).map((p) => {
    const mine = w.entries.filter((e) => e.project === p.project_id);
    const h = round2(mine.reduce((t, e) => t + e._hours, 0));
    const split2 = TIME_TYPES.map((t) => [t, round2(mine.filter((e) => e._type === t).reduce((s, e) => s + e._hours, 0))]).filter(([, x]) => x);
    const weekly = Number(p.weekly_hours) || 0;
    return el('tr', {},
      el('td', {}, p.project_id && projectOf(p.project_id) ? el('a', { class: 'project-link', href: `#project/${encodeURIComponent(p.project_id)}` }, p.display_name) : p.display_name),
      el('td', {}, el('div', { class: 'type-chips' }, split2.map(([t, x]) => el('span', { class: 'type-chip', 'data-type': t }, `${t} ${x}`)))),
      el('td', { class: 'num' }, `${h} h`),
      el('td', { class: 'num' }, weekly ? `${weekly} h` : ''),
      el('td', { class: 'num' }, projectOf(p.project_id) ? hoursText(p) : ''));
  });

  // Client-facing billable lists, plus Internal time on client projects for the boss
  const clientGroups = (type, onlyClients) => {
    const groups = new Map();
    for (const e of w.entries.filter((x) => [].concat(type).includes(x._type))) {
      const p = projectOf(e.project) || (clientById(e.project) ? { client: e.project } : {});
      if (onlyClients && isSecondary(p)) continue;
      const c = p.client || 'WIPP';
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c).push(e);
    }
    return [...groups];
  };
  const listText = (c, list, label) => [`Week of ${shortDate(ws)} - ${c} ${label}`,
    ...list.map((e) => `${[e.ticket_id, e.task].filter(Boolean).join(' ')} - ${e._hours} h`),
    `Total ${round2(list.reduce((t, e) => t + e._hours, 0))} h`].join('\n');
  // Edit mode: each entry gets a time type picker, so work can move between Billable and not billed
  state.billEdit = state.billEdit || {};
  state.billShut = state.billShut || {};
  const retype = async (e, type) => {
    try {
      status('Saving…');
      await post('session', { action: 'log_edit', log_id: e.log_id, time_type: type });
      const l = state.data.log.find((x) => x.log_id === e.log_id);
      if (l) l.time_type = type;
      render();
      status(`${[e.ticket_id, e.task].filter(Boolean).join(' ')} is now ${type}`);
      setTimeout(() => status(''), 1800);
    } catch (ex) { status(`Could not save: ${ex.message}`); }
  };
  const groupPanel = (title, groups, label, empty) => {
    const editing = self && state.billEdit[title];
    return el('div', { class: `panel${editing ? ' bill-editing' : ''}` },
      el('div', { class: 'projects-head' }, el('h3', {}, title),
        self && groups.length ? el('button', { type: 'button', class: 'link', onclick: () => { state.billEdit[title] = !editing; render(); } }, editing ? 'Done' : 'Edit') : null),
      editing ? el('p', { class: 'field-hint' }, 'Change an entry\'s type to move it between billed and not billed. It saves right away') : null,
      groups.length ? groups.map(([c, list]) => el('details', { class: 'bill-group', open: !state.billShut[`${title}|${c}`],
        ontoggle: (ev) => { state.billShut[`${title}|${c}`] = !ev.target.open; } },
        el('summary', { class: 'bill-sum' },
          el('strong', {}, `${c}: ${round2(list.reduce((t, e) => t + e._hours, 0))} h`),
          el('span', { class: 'bill-count' }, plural(list.length, 'entry')),
          // Copying shouldn't open or close the list
          el('span', { class: 'bill-copy', onclick: (ev) => ev.preventDefault() }, copyButton(() => listText(c, list, label)))),
        el('ul', { class: 'bill-list' }, list.map((e) => el('li', {},
          el('span', {}, [e.ticket_id, e.source === 'Calendar' ? `MEETING: ${e.task}` : e.task].filter(Boolean).join(' '), e.what_was_done && /^misc$/i.test(e.task) ? el('span', { class: 'bill-note' }, ` ${e.what_was_done}`) : null),
          editing ? el('select', { class: 'inline-select', 'aria-label': `Time type for ${e.log_id}`, onchange: (ev) => retype(e, ev.target.value) },
            ['Billable', 'Non-billable', 'Internal'].map((x) => el('option', { value: x, selected: e._type === x }, x))) : null,
          el('span', { class: 'num' }, `${e._hours} h`)))))) : el('p', { class: 'meter-empty' }, empty));
  };

  // Entries with no time, named so they're easy to find (they count 0 h toward the week)
  const noTimeList = w.entries.filter((e) => !e._hours && e.source !== 'Removed');
  const noTime = noTimeList.length;
  const noTimeNote = noTime ? el('div', { class: 'field-hint' },
    `${plural(noTime, 'entry')} this week ${noTime === 1 ? 'has' : 'have'} no time, so ${noTime === 1 ? 'it counts' : 'they count'} 0 h. ${self ? 'Click one to add its time' : ''}`,
    el('ul', { class: 'notime-list' }, noTimeList.map((e) => el('li', {},
      self ? el('a', { href: `#log/${e.log_id}`, onclick: (ev) => { ev.preventDefault(); openLogEdit(e); } },
        `${shortDate(e._day)}: ${[e.ticket_id, e.source === 'Calendar' ? `MEETING: ${e.task}` : e.task].filter(Boolean).join(' ')} (${e.log_id})`)
        : `${shortDate(e._day)}: ${[e.ticket_id, e.task].filter(Boolean).join(' ')} (${e.log_id})`)))) : null;

  const picker = state.data.people.length > 1 ? el('label', { class: 'person-pick' }, el('span', {}, 'View hours for'),
    el('select', { onchange: (e) => { state.hoursPerson = e.target.value; render(); } },
      state.data.people.map((n) => el('option', { value: n, selected: n === person }, n === me ? `${n} (you)` : n)))) : null;
  const notice = !set.setUp ? el('div', { class: 'panel setup-notice' },
    el('h3', {}, `${who} not set up hour allocation preferences yet`),
    el('p', {}, `Hours still show up here from the Log, tied to the tasks ${self ? 'you complete' : `${person} completes`} and any sessions.`),
    self ? el('button', { type: 'button', class: 'top-btn solid', onclick: () => openHoursSetup() }, 'Set up my hours') : null) : null;

  view.replaceChildren(...[
    el('div', { class: 'projects-head' },
      el('h2', { id: 'hours-title' }, 'Planning'),
      picker,
      workOnlyToggle(),
      el('div', { class: 'week-nav' },
        el('button', { type: 'button', class: 'secondary nav-btn', 'aria-label': 'Previous week', onclick: () => { state.week = addDays(ws, -7); render(); } }, '‹'),
        el('strong', {}, `Week of ${shortDate(ws)} to ${shortDate(addDays(ws, 6))}`),
        el('button', { type: 'button', class: 'secondary nav-btn', 'aria-label': 'Next week', onclick: () => { state.week = addDays(ws, 7); render(); } }, '›'),
        ws !== mondayOf(todayIso()) ? el('button', { type: 'button', class: 'link', onclick: () => { state.week = mondayOf(todayIso()); render(); } }, 'This week') : null)),
    notice,
    el('div', { class: 'panel' },
      el('div', { class: 'projects-head' }, el('h3', {}, 'This week'),
        el('span', {}, el('button', { type: 'button', class: 'link month-icon', title: 'Month view', 'aria-label': 'Month view', onclick: () => openMonth() }, '📅'),
          self ? el('button', { type: 'button', class: 'link month-icon pref-icon', title: 'Preferences', 'aria-label': 'Preferences', onclick: () => openHoursSetup('time') }, PREF_ICON()) : null)),
      set.notes ? el('p', { class: 'field-hint' }, set.notes) : null,
      w.total || capped ? bar : null,
      planLine,
      el('div', { class: 'legend' }, [...TIME_TYPES, ...(capped ? ['Planned', 'Not planned'] : []), ...(showEdu ? ['Education'] : [])].map((t) =>
        el('button', { type: 'button', class: 'legend-item', 'data-type': t, onclick: () => openTypeBreakdown(t, ws, person) }, t)),
        ...segs.filter(([t]) => STATIC_SEGS.includes(t) && t !== 'Education planned').map(([t]) => el('span', { class: 'legend-item static', 'data-type': t }, t === 'Outside job' ? set.externalLabel : t === 'Education open' ? 'Education to plan' : t))),
      dayRow,
      noTimeNote),
    // The WIPP framework can be turned off in Settings; then it's a slim gray row with the switch to turn it back on
    set.setUp && capped && self && ((hoursPlan(person) || {}).raw || {}).framework_on === false ? el('div', { class: 'panel fw-off' },
      el('label', { class: 'switch' }, el('input', { type: 'checkbox', onchange: async (e) => {
        if (!e.target.checked) return;
        const raw = (hoursPlan(person) || {}).raw || {};
        status('Saving…');
        await post('session', { action: 'hours_setup', hours_plan: { ...raw, framework_on: true } });
        await load(); status('WIPP framework on'); setTimeout(() => status(''), 1500);
      } }), 'Utilize WIPP framework'))
    : set.setUp ? el('div', { class: 'panel' },
      el('div', { class: 'projects-head' }, el('h3', {}, capped ? 'WIPP framework' : 'Where the time went'),
        self ? el('button', { type: 'button', class: 'link', onclick: () => openHoursSetup(capped ? 'framework' : 'time') }, 'Preferences') : null),
      !capped ? el('p', { class: 'field-hint' }, 'No weekly cap, so this shows how logged time splits up') : null,
      framework) : null,
    el('div', { class: 'panel' },
      el('h3', {}, 'By project'),
      projRows.length ? el('div', { class: 'table-wrap flat' }, el('table', { class: 'tasks-table hours-table' },
        el('thead', {}, el('tr', {}, ['Project', 'Time types', 'This week', 'Weekly target', 'Total'].map((h, i) => el('th', { scope: 'col', class: i > 1 ? 'num' : null }, el('span', { class: 'th' }, h))))),
        el('tbody', {}, projRows))) : el('p', { class: 'meter-empty' }, 'Nothing logged this week yet.')),
    el('div', { class: 'page-grid' },
      groupPanel('Billable by client', clientGroups('Billable', false), 'billable', 'No billable time this week yet.'),
      groupPanel('Not billed on client projects', clientGroups(['Non-billable', 'Internal'], true), 'not billed (meetings, internal)', 'No unbilled time on client projects this week.')),
  ].filter(Boolean));
  // The game plan sits right under "This week" (your own hours only)
  const weekPanel = [...view.querySelectorAll('.panel')].find((p) => (p.querySelector('h3') || {}).textContent === 'This week');
  if (self && weekPanel && typeof gamePlanPanel === 'function') weekPanel.after(gamePlanPanel(ws));
  // Workload sits below the game plan card
  if (typeof workloadPanel === 'function' && weekPanel) {
    const gp = weekPanel.nextElementSibling && self ? weekPanel.nextElementSibling : weekPanel;
    gp.after(workloadPanel());
  }
}

// Click a color in the week bar (or its label): what makes up that time this week, with a quick type switch
function openTypeBreakdown(type, ws, person = state.data.user.name) {
  const dlg = $('dialog');
  const self = person === state.data.user.name;
  const label = (e) => [e.ticket_id, e.source === 'Calendar' ? `MEETING: ${e.task}` : e.task].filter(Boolean).join(' ');
  const dayName = (d) => parseIso(d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const close = el('button', { type: 'button', class: 'secondary', onclick: () => dlg.close() }, 'Close');
  const draw = () => {
    const w = weekData(ws, person);
    let body;
    if (type === 'Planned' || type === 'Not planned') {
      const g = (state.gp || {})[ws];
      const blocks = g && g.loaded ? g.blocks.filter((b) => !b.session_id).sort((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`)) : [];
      const today = todayIso();
      const nowM = new Date().getHours() * 60 + new Date().getMinutes();
      const meets = g && g.loaded ? g.busy.filter((x) => gpIsMeeting(x) && (x.date > today || (x.date === today && gpMin(x.end) > nowM))) : [];
      body = type === 'Not planned'
        ? [el('p', {}, 'Hours toward your weekly target that no plan block or meeting covers yet. Generate the plan or add blocks in the game plan to fill them.')]
        : !blocks.length && !meets.length ? [el('p', { class: 'meter-empty' }, 'Nothing planned and not logged yet. Open the game plan to load or generate this week.')]
          : [el('ul', { class: 'bill-list' },
            blocks.map((b) => el('li', {}, el('span', {}, `${dayName(b.date)}, ${clock(b.start)}: ${gpFocus(b) || 'Work block'}`), el('span', { class: 'num' }, `${round2(gpLen(b))} h`))),
            meets.map((x) => el('li', {}, el('span', {}, `${dayName(x.date)}, ${clock(x.start)}: MEETING: ${String(x.source).replace(/^Meeting: /, '')}`), el('span', { class: 'num' }, `${round2((gpMin(x.end) - gpMin(x.start)) / 60)} h`))))];
    } else {
      const list = w.entries.filter((e) => e._type === type).sort((a, b) => String(a.completed_at).localeCompare(String(b.completed_at)));
      const byProj = new Map();
      list.forEach((e) => { if (!byProj.has(e.project)) byProj.set(e.project, []); byProj.get(e.project).push(e); });
      body = !list.length ? [el('p', { class: 'meter-empty' }, `No ${type} time logged this week.`)]
        : [...byProj].map(([pid, items]) => el('div', { class: 'bill-group' },
          el('div', { class: 'projects-head' }, el('strong', {}, (projectOf(pid) || {}).display_name || pid || 'No project'),
            el('span', {}, `${round2(items.reduce((t, e) => t + e._hours, 0))} h`)),
          el('ul', { class: 'bill-list type-list' }, items.map((e) => el('li', {},
            el('span', { class: 'type-day' }, dayName(e._day)),
            self ? el('button', { type: 'button', class: 'link type-open', title: 'Open this entry', onclick: () => swapTo(() => openLogEdit(state.data.log.find((l) => l.log_id === e.log_id) || e)) }, label(e))
              : el('span', { class: 'type-open' }, label(e)),
            self ? el('select', { class: 'inline-select', 'aria-label': `Time type for ${e.log_id}`, onchange: async (ev) => {
              const to = ev.target.value;
              try {
                status('Saving…');
                await post('session', { action: 'log_edit', log_id: e.log_id, time_type: to });
                const l = state.data.log.find((x) => x.log_id === e.log_id);
                if (l) l.time_type = to;
                render(); draw();
                status(`${label(e)} is now ${to}`); setTimeout(() => status(''), 1800);
              } catch (ex) { status(`Could not save: ${ex.message}`); }
            } }, TIME_TYPES.map((x) => el('option', { value: x, selected: e._type === x }, x))) : null,
            el('span', { class: 'num' }, `${e._hours} h`))))));
    }
    const total = type === 'Planned' || type === 'Not planned' ? null : round2(w.byType[type] || 0);
    dlg.replaceChildren(dialogX(), el('div', { class: 'form type-break', 'data-type': type },
      el('h2', {}, el('span', { class: 'legend-item static', 'data-type': type }, type), total !== null ? ` ${total} h this week` : ''),
      self && total !== null ? el('p', { class: 'field-hint' }, 'Click an entry to open it, or switch its type right here. It saves right away') : null,
      ...body,
      el('div', { class: 'form-actions' }, close)));
  };
  draw();
  dlg.classList.add('wide');
  if (!dlg.open) dlg.showModal();
}

// Preferences: weekly target (or no cap), framework percent ranges, and work windows for the game planner
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// The weekly target notes: a little encouragement (or a gentle warning) as the number climbs. Workshop freely
const WEEK_MAX = 100; // a clean ceiling: 168 hours minus sleep, and then some for being a human
// [lowest total, note when it's all work, note with non-work time factored in (null: same note)]
const TARGET_NOTES = [
  [WEEK_MAX, 'Technically possible, wildly unwise. Probably time to outsource', null],
  [81, 'Approaching burnout territory! Save some space for self-care, and please be kind to yourself', null],
  [61, 'Okay, high achiever, leave yourself some time to regenerate', 'Busy but balanced, leave time for rest'],
  [51, 'Pedal to the metal, boss', 'Busy but balanced'],
  [41, 'Okay, ambitious. I see you', 'Busy but balanced'],
  [30, 'A solid work week', null],
  [10, 'Solid contribution', null],
  [0.5, "Keepin' it light", null],
];
const ALLOC_KINDS = [['education', 'Education'], ['job', 'Additional work'], ['personal', 'Personal projects'], ['other', 'Other']];

// focus: 'time' opens Availability and Time allocation, 'framework' opens the WIPP framework, and scrolls to it
function openHoursSetup(focus = '') {
  const plan = hoursPlan(state.data.user.name) || { target: 40, noCap: false, frameworkPct: FRAMEWORK.map(([l, , lo, hi]) => [l, lo, hi]), windows: DEFAULT_WINDOWS, raw: {} };
  const raw = plan.raw || {};
  const isNew = !hoursPlan(state.data.user.name);
  // Weekly hours: one target, with non-work time factored in below it. A change applies to this week and every
  // week after it until changed again; weeks before keep the targets they had (saved as dated periods)
  const nextWs = mondayOf(todayIso());
  const cur = weekPlan(plan, nextWs);
  const curPeriod = (Array.isArray(raw.periods) ? raw.periods : []).filter((x) => toIso(x.from) && mondayOf(toIso(x.from)) <= nextWs)
    .sort((a, b) => String(a.from).localeCompare(String(b.from))).pop() || {};
  const allocs = Array.isArray(curPeriod.allocations) ? curPeriod.allocations.map((x) => ({ ...x }))
    : [...(cur.education ? [{ kind: 'education', label: '', hours: cur.education }] : []),
      ...(cur.external ? [{ kind: 'job', label: cur.externalLabel === 'Outside job' ? '' : cur.externalLabel, hours: cur.external }] : [])];
  let factor = allocs.length > 0;
  const allocSum = () => (factor ? round2(allocs.reduce((t, x) => t + (Number(x.hours) || 0), 0)) : 0);
  const targetIn = el('input', { name: 'hours_target', type: 'number', min: 0, max: WEEK_MAX, step: 0.5, value: round2(cur.work + (cur.education || 0) + (cur.external || 0)) || plan.target });
  const note = el('p', { class: 'target-note' });
  const workLine = el('p', { class: 'field-hint' });
  const total = () => Number(targetIn.value) || 0;
  const showNote = () => {
    if (total() > WEEK_MAX) targetIn.value = WEEK_MAX;
    const t = total();
    const hit = TARGET_NOTES.find(([min]) => t >= min);
    const mixed = factor && allocSum() > 0;
    const offSoon = offs.some((x) => x.week >= mondayOf(todayIso()) && Number(x.hours) > 0);
    note.textContent = [hit ? (mixed && hit[2]) || hit[1] : '', offSoon ? 'Time off on the books too, brilliant work-life balance!' : ''].filter(Boolean).join('. ');
    note.hidden = !note.textContent;
    const work = round2(Math.max(0, t - allocSum()));
    workLine.textContent = factor && allocSum() ? `Work target: ${work} h a week (${t} h minus ${allocSum()} h of non-work time)` : `All ${t} h count as work`;
  };
  targetIn.addEventListener('input', showNote);
  const allocBox = el('div', { class: 'pref-periods' });
  const num = (val, fn, label) => el('input', { type: 'number', min: 0, step: 0.5, value: val ?? '', 'aria-label': label, oninput: (e) => { fn(e.target.value === '' ? '' : Number(e.target.value)); showNote(); } });
  const drawAllocs = () => {
    allocBox.replaceChildren(...(factor ? [
      ...allocs.map((x, i) => el('div', { class: 'pref-period' },
        field('Kind', el('select', { onchange: (e) => { x.kind = e.target.value; } }, ALLOC_KINDS.map(([v, l]) => el('option', { value: v, selected: x.kind === v || null }, l)))),
        field('Name', el('input', { value: x.label || '', placeholder: 'Optional, like WGU or FedEx', oninput: (e) => { x.label = e.target.value; } })),
        field('Hours a week', num(x.hours, (v) => { x.hours = v; }, 'Hours a week')),
        el('button', { type: 'button', class: 'link', 'aria-label': 'Remove', onclick: () => { allocs.splice(i, 1); drawAllocs(); showNote(); } }, 'Remove'))),
      el('button', { type: 'button', class: 'link', onclick: () => { allocs.push({ kind: 'education', label: '', hours: 5 }); drawAllocs(); showNote(); } }, '+ Add non-work time'),
    ] : []));
  };
  const factorBox = el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: factor || null,
    onchange: (e) => { factor = e.target.checked; if (factor && !allocs.length) allocs.push({ kind: 'education', label: '', hours: 5 }); drawAllocs(); showNote(); } }), 'Factor in non-work time');
  // Time off: per week, hours and paid or unpaid. It shows hashed gray inside that week's work hours
  const offs = Object.entries(raw.time_off || {}).map(([ws, x]) => ({ week: ws, hours: x.hours, paid: !!x.paid, note: x.note || '' }));
  const offBox = el('div', { class: 'pref-periods' });
  const drawOffs = () => {
    offs.sort((a, b) => String(a.week).localeCompare(String(b.week)));
    offBox.replaceChildren(...[
      offs.length ? el('p', { class: 'field-hint' }, 'Hours off in a given week, paid or unpaid. They come out of that week\'s work hours and show hashed gray in the bar') : null,
      ...offs.map((x, i) => el('div', { class: 'pref-period' },
        field('Week of', el('input', { type: 'date', value: x.week || '', onchange: (e) => { x.week = e.target.value ? mondayOf(e.target.value) : ''; drawOffs(); } })),
        field('Hours off', num(x.hours, (v) => { x.hours = v; }, 'Hours off')),
        el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: x.paid || null, onchange: (e) => { x.paid = e.target.checked; } }), 'Paid'),
        field('Note', el('input', { value: x.note, placeholder: 'Holiday, appointment…', oninput: (e) => { x.note = e.target.value; } })),
        el('button', { type: 'button', class: 'link', 'aria-label': 'Remove this time off', onclick: () => { offs.splice(i, 1); drawOffs(); showNote(); } }, 'Remove')))].filter(Boolean));
  };
  drawOffs();
  drawAllocs();
  showNote();


  // WIPP framework (admins): percent of the weekly hours for each kind of work
  const fwRows = FRAMEWORK.map(([label, , dlo, dhi, hint]) => {
    const own = plan.frameworkPct.find((f) => f[0] === label) || [label, dlo, dhi];
    const calc = el('span', { class: 'field-hint' });
    const lo = el('input', { name: `min_${label}`, type: 'number', min: 0, max: 100, step: 5, value: own[1] });
    const hi = el('input', { name: `max_${label}`, type: 'number', min: 0, max: 100, step: 5, value: own[2] });
    const show = () => { const t = round2(Math.max(0, total() - allocSum())); calc.textContent = `About ${round2((Number(lo.value) || 0) / 100 * t)} to ${round2((Number(hi.value) || 0) / 100 * t)} h a week. ${hint}`; };
    [lo, hi, targetIn].forEach((x) => x.addEventListener('input', show));
    show();
    return el('div', { class: 'pref-fw' }, el('div', { class: 'fw-line' }, el('strong', {}, label),
      el('label', { class: 'fw-num' }, 'Min %', lo), el('label', { class: 'fw-num' }, 'Max %', hi)), calc);
  });
  // Off: no framework on the Planning tab, just a slim row to turn it back on. On by default
  let fwOn = raw.framework_on !== false;
  const fwBox = el('div', { class: 'fw-box', hidden: !fwOn || null }, el('p', { class: 'field-hint' }, 'Percent of your weekly work hours for each kind of work. The hours follow your work target'), ...fwRows);

  // Availability: when you're available to work, by day. Flexible opens a second window you're willing to flex
  // into (earlier, later or an evening); the game plan fills your available time first and only uses flexible time
  // when that falls short of your target. Busy times on your calendars are always left out
  const wins = plan.windows.map((w, i) => ({ ...DEFAULT_WINDOWS[i], ...w, main: [...(w.main || ['', ''])], extra: [...(w.extra || ['', ''])] }))
    .map((w) => ({ ...w, flexible: !!(w.extra[0] && w.extra[1]) }));
  const same = { wd: raw.same_weekdays !== false, we: isNew ? true : raw.same_weekends === true };
  const orderOpts = [['1', 'Fill first'], ['2', 'Fill second'], ['3', 'Fill last'], ['0', 'Blocked']];
  const winBox = el('div', { class: 'pref-windows' });
  const card = (label, days, weekend) => {
    const w = wins[days[0]];
    const setAll = (fn) => days.forEach((d) => fn(wins[d]));
    const time = (val, fn) => el('input', { type: 'time', step: 900, value: val || '', onchange: (e) => setAll((x) => fn(x, e.target.value)) });
    return el('div', { class: 'pref-day' },
      el('div', { class: 'pref-day-head' }, el('strong', {}, label), weekend ? el('em', { class: 'field-hint' }, 'Leave blank if unavailable') : null),
      el('div', { class: 'row' },
        field('Available from', time(w.main[0], (x, v) => { x.main[0] = v; })),
        field('to', time(w.main[1], (x, v) => { x.main[1] = v; })),
        field('Order (used for planning)', el('select', { onchange: (e) => setAll((x) => { x.order = Number(e.target.value); }) },
          orderOpts.map(([v, l]) => el('option', { value: v, selected: String(w.order ?? 1) === v }, l)))),
        el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: w.flexible || null,
          onchange: (e) => { setAll((x) => { x.flexible = e.target.checked; if (!x.flexible) x.extra = ['', '']; }); drawWins(); } }), 'Flexible')),
      w.flexible ? el('div', { class: 'row' },
        field('Flexible from', time(w.extra[0], (x, v) => { x.extra[0] = v; })),
        field('to', time(w.extra[1], (x, v) => { x.extra[1] = v; })),
        el('span', { class: 'field-hint' }, 'Time you\'re willing to flex into, earlier, later or an evening')) : null);
  };
  const drawWins = () => {
    // Sharing a setting copies the first day's values to the rest
    if (same.wd) [2, 3, 4, 5].forEach((d) => { wins[d] = { ...wins[1], main: [...wins[1].main], extra: [...wins[1].extra] }; });
    if (same.we) wins[6] = { ...wins[0], main: [...wins[0].main], extra: [...wins[0].extra] };
    winBox.replaceChildren(
      el('div', { class: 'row' },
        el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: same.wd || null, onchange: (e) => { same.wd = e.target.checked; drawWins(); } }), 'Same for all weekdays'),
        el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: same.we || null, onchange: (e) => { same.we = e.target.checked; drawWins(); } }), 'Same for both weekend days')),
      ...(same.wd ? [card('Weekdays', [1, 2, 3, 4, 5])] : [1, 2, 3, 4, 5].map((d) => card(DAY_NAMES[d], [d]))),
      ...(same.we ? [card('Weekends', [0, 6], true)] : [card('Saturday', [6], true), card('Sunday', [0], true)]));
  };
  drawWins();

  const meRow = (state.data.team || []).find((p) => p.name === state.data.user.name) || {};
  const role = String(meRow.role || state.data.user.role || 'member');
  const admin = role.toLowerCase() === 'admin';
  // Each section is a card: a slim row until clicked, then the whole card. They all start closed
  const opens = new Set(focus === 'time' ? ['availability', 'time'] : focus === 'framework' ? ['time'] : []);
  const setCard = (key, title, sub, kids) => el('details', { class: 'set-card', 'data-sec': key, open: opens.has(key) || null },
    el('summary', {}, el('strong', {}, title), sub ? el('span', { class: 'field-hint' }, sub) : null),
    el('div', { class: 'set-card-body' }, ...kids));
  const fwCheck = el('label', { class: 'switch', id: 'fw-check' }, el('input', { type: 'checkbox', name: 'fw_on', checked: fwOn || null,
    onchange: (e) => { fwOn = e.target.checked; fwBox.hidden = !fwOn; } }), 'Utilize WIPP framework');
  const form = showDialog('Account settings', [
    el('div', { class: 'settings-grid' },
      el('span', { class: 'field-label' }, 'Name'), el('span', {}, state.data.user.name),
      el('span', { class: 'field-label' }, 'Access level'), el('span', {}, admin ? 'Admin: every project, task, plan and Log' : 'Member: your assigned projects and tasks'),
      el('span', { class: 'field-label' }, 'Sign-in'), el('span', {}, 'Private key link. Google sign-in with your WIPP Data account is planned')),
    setCard('connections', 'Connections', 'Coming soon', [
      el('p', { class: 'field-hint' }, 'Coming with the multi-user phase: connect your own Google Calendar (busy times for the game plan), Google Drive (project notes), n8n, and Claude or ChatGPT, each through its own sign-in')]),
    setCard('availability', 'Availability', 'When you\'re available to work', [
      el('p', { class: 'field-hint' }, 'The game plan fills your available time first, in the order you pick, and uses flexible time only when that falls short of your target. Busy times on your calendars are always left out. Blocked days get nothing planned, but you can still drag work there'),
      winBox]),
    setCard('time', 'Time allocation', 'Weekly target, non-work time, time off', [
      el('div', { class: 'row' },
        field('Weekly target hours', targetIn, '*Applies to current and future weeks until changed'),
        el('label', { class: 'switch' }, el('input', { type: 'checkbox', name: 'no_cap', checked: plan.noCap || null }), 'No weekly cap, just track what I log')),
      note,
      workLine,
      factorBox,
      el('p', { class: 'field-hint' }, 'For study time, additional work, personal projects or anything else that shares your week. It comes out of your weekly target, and the rest is your work target. Education shows in peach; everything else shows hashed gray'),
      allocBox,
      el('div', { class: 'pref-inline-head' }, el('h3', { class: 'end-title' }, 'Time off'),
        el('button', { type: 'button', class: 'link', onclick: () => { offs.push({ week: mondayOf(todayIso()), hours: 8, paid: false, note: '' }); drawOffs(); showNote(); } }, '+ Add time off')),
      offBox,
      admin ? fwCheck : null,
      admin ? fwBox : null]),
    setCard('notifications', 'Notifications', 'Coming soon', [
      el('p', { class: 'field-hint' }, 'Coming with phone and desktop alerts: new task, completions and notes, blockers cleared, tasks due today')]),
  ], async (v) => {
    const t = Math.min(WEEK_MAX, Number(v.hours_target) || 0);
    const rows = factor ? allocs.filter((x) => Number(x.hours) > 0) : [];
    const sum = (kinds) => round2(rows.filter((x) => kinds.includes(x.kind)).reduce((s, x) => s + Number(x.hours), 0));
    const outside = rows.filter((x) => x.kind !== 'education');
    const period = { from: nextWs, total: t, work: round2(Math.max(0, t - sum(['education', 'job', 'personal', 'other']))), education: sum(['education']),
      external: sum(['job', 'personal', 'other']), external_label: outside.map((x) => x.label || ALLOC_KINDS.find(([k]) => k === x.kind)[1]).join(', '),
      allocations: rows.map((x) => ({ kind: x.kind, label: x.label || '', hours: Number(x.hours) })) };
    // Weeks before this one keep their periods; this week's and anything further ahead is replaced by this setting
    const past = (Array.isArray(raw.periods) ? raw.periods : []).filter((x) => toIso(x.from) && mondayOf(toIso(x.from)) < nextWs);
    const windows = wins.map((w) => ({ main: w.main, extra: w.flexible ? w.extra : ['', ''], order: Number(w.order) || 0, flexible: !!w.flexible }));
    const hours_plan = {
      ...raw, no_cap: v.no_cap === 'on', same_weekdays: same.wd, same_weekends: same.we,
      framework_on: admin ? v.fw_on === 'on' : raw.framework_on,
      framework_pct: admin ? FRAMEWORK.map(([label]) => [label, Number(v[`min_${label}`]) || 0, Number(v[`max_${label}`]) || 0]) : (raw.framework_pct || plan.frameworkPct),
      windows,
      periods: [...past, period],
      time_off: Object.fromEntries(offs.filter((x) => x.week && Number(x.hours) > 0).map((x) => [x.week, { hours: Number(x.hours), paid: !!x.paid, ...(x.note ? { note: x.note } : {}) }])),
    };
    delete hours_plan.frozen; delete hours_plan.frozen_until; delete hours_plan.framework;
    await post('session', { action: 'hours_setup', hours_target: t, hours_plan });
    status('Settings saved');
  }, 'Save settings');
  // Jump to the part asked for
  const target = focus === 'framework' ? form.querySelector('#fw-check') : focus === 'time' ? form.querySelector('[data-sec="availability"]') : null;
  if (target) setTimeout(() => target.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
}

function openWeekEdit(ws, set) {
  showDialog(`Adjust week of ${shortDate(ws)}`, [
    el('div', { class: 'row' },
      field('Hours this week', el('input', { name: 'capacity_hours', type: 'number', min: 0, step: 0.25, value: set.capacity }), 'Just this week; your weekly target stays the same')),
    field('Notes', el('input', { name: 'notes', value: set.notes || '' })),
  ], async (v) => {
    await post('session', { action: 'week_save', week_start: ws, ...v });
    status('Week saved');
  }, 'Save week');
}

// Next due date for a repeating task, same rule as the webhook (always after today)
function nextDue(t) {
  let d = parseIso(toIso(t.due_date) || todayIso());
  const today = parseIso(todayIso());
  do {
    if (t.repeat === 'Monthly') d.setMonth(d.getMonth() + 1);
    else d.setDate(d.getDate() + (t.repeat === 'Every 2 weeks' ? 14 : 7));
  } while (d <= today);
  return isoOf(d);
}

// ---------- week at a glance (top of the dashboard) ----------
function renderWeekStrip(view) {
  const box = $('week-strip');
  box.hidden = view !== 'home';
  if (box.hidden) return;
  const ws = mondayOf(todayIso());
  const set = weekSettings(ws);
  if (!set.setUp) {
    box.replaceChildren(el('a', { class: 'week-card', href: '#hours', style: 'text-decoration: none; color: inherit' },
      el('div', {}, el('h2', {}, 'This week'), el('span', { class: 'week-sub' }, `${shortDate(ws)} to ${shortDate(addDays(ws, 6))}`)),
      el('p', { class: 'week-sub' }, 'Set up your weekly hours in the Hours tab to see your progress here'), el('span', {})));
    return;
  }
  const available = set.noCap ? 0 : Math.max(0, set.capacity - set.frozen);
  const w = weekData(ws);
  const live = liveSession();
  const sessHours = round2(w.sessions.reduce((t, s) => t + (Number(s.hours) || 0), 0) + (live ? sessionMinutes(live) / 60 : 0));
  const worked = round2(Math.max(w.total, sessHours - w.edu));
  const showEdu = !workOnly() && (set.education > 0 || w.edu > 0);
  // No on-pace marker for now: it comes back once the game planner knows the week's planned blocks
  const pct = available ? Math.min(100, (worked / available) * 100) : (worked ? 100 : 0);
  box.replaceChildren(el('a', { class: 'week-card', href: '#hours', style: 'text-decoration: none; color: inherit' },
    el('div', {}, el('h2', {}, 'This week'), el('span', { class: 'week-sub' }, `${shortDate(ws)} to ${shortDate(addDays(ws, 6))}`)),
    el('div', { class: 'pace-wrap' },
      el('div', { class: 'pace', role: 'img', 'aria-label': available ? `${worked} of ${available} hours` : `${worked} hours logged` },
        // Same colors as the Planning tab: each time type, then any running session time not logged yet
        el('div', { class: 'pace-segs', style: `width: calc(${pct}% - 6px)` },
          [...TIME_TYPES.map((t) => [t, w.byType[t] || 0]), ['Session', round2(Math.max(0, worked - w.total))]].filter(([, x]) => x > 0)
            .map(([t, x]) => el('div', { class: 'pace-seg', 'data-type': t, style: `flex: ${x} 1 0`, title: `${t}: ${round2(x)} h` }))))),
    el('div', { class: 'week-num' }, `${worked}`, el('small', {}, available ? `of ${available} h` : 'h logged'),
      showEdu ? el('small', { class: 'week-edu' }, `Education ${w.edu} of ${set.education} h`) : null)));
  // Month at a glance, from the dashboard too
  box.append(el('div', { class: 'week-strip-month' }, el('button', { type: 'button', class: 'link month-icon', title: 'Month view', 'aria-label': 'Month view', onclick: () => openMonth() }, '📅')));
  if (typeof workloadStrip === 'function') box.append(workloadStrip());
}

function sessionList(list) {
  return el('ul', { class: 'sess-list' }, list.map((s) => el('li', {},
    el('strong', {}, `${shortDate(s.date)}`),
    el('span', { class: 'muted grow' }, `${clock(s.start)} to ${clock(s.end)}, ${s.hours || 0} h${s.status === 'Needs review' ? ', needs review' : ''}`),
    s.timesheet_line ? copyButton(() => s.timesheet_line, 'Copy snippet') : null,
    el('button', { type: 'button', class: 'link', onclick: () => openEndSession(s, true) }, s.status === 'Needs review' ? 'Review' : 'Edit'))));
}

// ---------- search ----------
// Finds open tasks and finished work (Log) by task number or keywords; every word must match
function searchItems(q) {
  const d = state.data;
  const raw = q.trim().toLowerCase();
  if (!raw) return [];
  const num = /^t-?\s*(\d+)$/i.exec(raw) || /^(\d+)$/.exec(raw);
  const words = raw.split(/\s+/);
  const hit = (text, id) => (num ? idNum(id) === Number(num[1]) : words.every((w) => text.includes(w)));
  const tasks = d.tickets.map((t) => ({ kind: 'task', t, text: [t.ticket_id, t.task, t.description, t.notes, t.category, projectName(t.project), t.assignee].join(' ').toLowerCase() }))
    .filter((x) => hit(x.text, x.t.ticket_id))
    .sort((a, b) => idNum(a.t.ticket_id) - idNum(b.t.ticket_id));
  const openIds = new Set(d.tickets.map((t) => t.ticket_id));
  const done = d.log.filter((l) => !openIds.has(l.ticket_id))
    .map((l) => ({ kind: 'log', l, text: [l.ticket_id, l.task, l.what_was_done, projectName(l.project)].join(' ').toLowerCase() }))
    .filter((x) => hit(x.text, x.l.ticket_id || 'none'));
  return [...tasks, ...done].slice(0, 15);
}
function renderSearch() {
  const box = $('search-box');
  const out = $('search-results');
  const q = box.value;
  if (!q.trim() || !state.data) { out.hidden = true; return; }
  const items = searchItems(q);
  out.replaceChildren(...(items.length ? items.map((x) => {
    const isTask = x.kind === 'task';
    const id = isTask ? x.t.ticket_id : x.l.ticket_id;
    const title = isTask ? x.t.task : x.l.task;
    const sub = isTask
      ? [projectName(x.t.project), x.t.status !== 'Open' ? x.t.status : '', x.t.due_date ? `Due ${x.t.due_date}` : ''].filter(Boolean).join(', ')
      : [projectName(x.l.project), `Done ${String(x.l.completed_at || '').slice(0, 10)}`].join(', ');
    return el('button', { type: 'button', class: 'search-item', role: 'option', onclick: () => {
      out.hidden = true; box.value = '';
      if (isTask) openTask({ task: x.t }); else openLogEdit(x.l);
    } },
      el('span', { class: 'search-title' }, [id, title].filter(Boolean).join(' ')),
      el('span', { class: 'search-sub' }, sub));
  }) : [el('p', { class: 'search-none' }, 'No tasks match')]));
  out.hidden = false;
}

// ---------- events ----------
window.addEventListener('hashchange', () => {
  const v = route().view;
  // A project page opens focused (Up next tucked away); Back to the dashboard returns to the dual layout
  if (v === 'project' && state.lastView !== 'project') state.projLayout = 'projects';
  if (v === 'home' && state.lastView === 'project') state.layout = 'split';
  state.lastView = v;
  render();
  window.scrollTo(0, 0);
});
$('search-box').addEventListener('input', renderSearch);
$('search-box').addEventListener('focus', renderSearch);
$('search-box').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.target.value = ''; $('search-results').hidden = true; }
  if (e.key === 'Enter') { const first = $('search-results').querySelector('.search-item'); if (first) first.click(); }
});
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('search-results').hidden = true; });
$('push-left').addEventListener('click', pushLeft);
$('push-right').addEventListener('click', pushRight);
$('strip-left').addEventListener('click', () => setLayout('split'));
$('strip-right').addEventListener('click', () => setLayout('split'));
$('next-fold').addEventListener('click', () => {
  state.nextFolded = !state.nextFolded;
  applyLayout(route().view);
  if (state.nextFolded) {
    const target = route().view === 'project' ? $('view-project') : $('view-home');
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});
$('session-btn').addEventListener('click', () => sessionAction('start'));
$('refresh').addEventListener('click', () => load());
// Table size: shrinks or grows just the task table so more fits on a phone, without the page drifting off the screen
(function tableZoom() {
  const steps = [0.6, 0.7, 0.8, 0.9, 1];
  let z = 1;
  try { z = Number(localStorage.getItem('pd_table_zoom')) || 1; } catch (e) { /* ignore */ }
  const apply = () => { $('task-table').style.zoom = z === 1 ? '' : String(z); $('zoom-in').disabled = z >= 1; $('zoom-out').disabled = z <= steps[0];
    try { localStorage.setItem('pd_table_zoom', String(z)); } catch (e) { /* ignore */ } };
  const move = (d) => { const i = steps.indexOf(z); z = steps[Math.max(0, Math.min(steps.length - 1, (i < 0 ? steps.length - 1 : i) + d))]; apply(); };
  $('zoom-out').addEventListener('click', () => move(-1));
  $('zoom-in').addEventListener('click', () => move(1));
  apply();
}());
$('new-task').addEventListener('click', () => state.data && openTask({}));
$('new-project').addEventListener('click', () => state.data && openProject(null));
$('ticketing').addEventListener('change', (e) => { state.ticketing = e.target.checked; render(); });
$('show-closed').addEventListener('change', (e) => { state.showClosed = e.target.checked; render(); });
$('gate-form').addEventListener('submit', (e) => {
  e.preventDefault();
  saveKey($('gate-key').value.trim());
  load();
});

state.lastView = route().view;
load();
// Keep the session timer fresh
setInterval(() => { if (state.data && liveSession()) renderSessionBar(); }, 30000);
setInterval(poll, POLL_MS);
document.addEventListener('visibilitychange', poll);

// Every popup: an X in the top corner, and a click outside the box closes it
function dialogX() {
  return el('button', { type: 'button', class: 'dialog-x', 'aria-label': 'Close', title: 'Close', onclick: () => $('dialog').close() }, '×');
}
(function enhanceDialog() {
  const dlg = $('dialog');
  if (!dlg) return;
  const open = dlg.showModal.bind(dlg);
  dlg.showModal = () => { if (!dlg.querySelector(':scope > .dialog-x')) dlg.prepend(dialogX()); open(); };
  // Clicks on the dark backdrop land on the dialog itself, outside its box
  dlg.addEventListener('mousedown', (e) => { dlg._downOutside = e.target === dlg && outsideBox(e); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg && dlg._downOutside && outsideBox(e)) dlg.close(); dlg._downOutside = false; });
  dlg.addEventListener('close', () => dlg.classList.remove('wide', 'xwide'));
  function outsideBox(e) { const r = dlg.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; }
}());

// ---------- quick tasks ----------
// Saved task templates per project (Projects column quick_tasks, a JSON list). The lightning icon on a project
// card opens them: run one to create the task with its saved title, notes, time type, estimate and priority,
// make new ones, borrow one from another project, or pin one to the card as its own small button
const QT_ICONS = {
  video: ['Meeting or call', '<rect x="3" y="7" width="12" height="10" rx="2"/><path d="M15 11l6-3v8l-6-3z"/>'],
  notes: ['Notes', '<path d="M6 3h9l4 4v14H6z"/><path d="M9 11h7M9 15h7M9 7h4"/>'],
  mail: ['Email', '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>'],
  phone: ['Phone', '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z"/>'],
  check: ['Check-in', '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>'],
  calendar: ['Planning', '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'],
  bolt: ['Quick task', '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>'],
};
const qtSvg = (icon, size = 15) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${(QT_ICONS[icon] || QT_ICONS.bolt)[1]}</svg>`;
function quickTasksOf(p) {
  try { const list = JSON.parse(p.quick_tasks || '[]'); return Array.isArray(list) ? list : []; } catch (e) { return []; }
}
async function saveQuickTasks(p, list) {
  const before = p.quick_tasks;
  p.quick_tasks = JSON.stringify(list);
  try { await post('project', { project_id: p.project_id, quick_tasks: p.quick_tasks }); }
  catch (ex) { p.quick_tasks = before; throw ex; }
}
// Running a quick task creates a real task from the template, assigned to you
async function runQuickTask(p, q) {
  const body = { task: q.task, description: q.notes || '', project: p.project_id, assignee: state.data.user.name,
    priority: q.priority || 'Medium', est_hours: Number(q.est_hours) || 0.5 };
  if (q.time_type) body.time_type = q.time_type;
  if (q.due === 'today') body.due_date = todayIso();
  status(`Creating "${q.task}"…`);
  try {
    const out = await post('ticket', body);
    const id = out.ticket_id || (out.ticket || {}).ticket_id || '';
    await load(false, true);
    status(`${id ? `${id} ` : ''}${q.task} added to ${p.display_name}`);
  } catch (ex) { status(`Could not create it: ${ex.message}`); }
}
function quickButtons(p) {
  const list = quickTasksOf(p);
  const pinned = list.filter((q) => q.pinned).map((q) => {
    const b = el('button', { type: 'button', class: 'qt-pin', title: `Quick task: ${q.task} (creates it now)`, 'aria-label': `Run quick task ${q.task}`,
      onclick: () => runQuickTask(p, q) });
    b.innerHTML = qtSvg(q.icon, 14);
    b.append(el('span', {}, q.label || shortLabel(q.task)));
    return b;
  });
  const open = el('button', { type: 'button', class: `qt-btn${list.length ? ' has' : ''}`, title: 'Quick tasks', 'aria-label': `Quick tasks for ${p.display_name}`,
    onclick: () => openQuickTasks(p) });
  open.innerHTML = qtSvg('bolt', 16);
  if (list.length) open.append(el('span', { class: 'qt-count' }, String(list.length)));
  return [...pinned, open];
}
const shortLabel = (s) => { const w = String(s).split(/\s+/).slice(0, 3).join(' '); return w.length > 22 ? `${w.slice(0, 21)}…` : w; };

function openQuickTasks(p) {
  const list = quickTasksOf(p);
  const typeLabel = (q) => q.time_type || `${p.time_type || 'Billable'} (project default)`;
  const save = async (next, msg) => {
    try { await saveQuickTasks(p, next); status(msg || ''); render(); swapTo(() => openQuickTasks(p)); }
    catch (ex) { status(`Could not save: ${ex.message}`); }
  };
  const rows = list.length ? list.map((q, i) => {
    const icon = el('span', { class: 'qt-icon', title: (QT_ICONS[q.icon] || QT_ICONS.bolt)[0] }); icon.innerHTML = qtSvg(q.icon, 18);
    return el('div', { class: 'qt-row' }, icon,
      el('div', { class: 'qt-info' }, el('strong', {}, q.task),
        el('span', { class: 'field-hint' }, [fmtMins((Number(q.est_hours) || 0.5) * 60), typeLabel(q), q.priority || 'Medium', q.due === 'today' ? 'due today' : ''].filter(Boolean).join(' · '))),
      el('div', { class: 'qt-acts' },
        el('button', { type: 'button', class: 'primary small', onclick: () => { $('dialog').close(); runQuickTask(p, q); } }, 'Run'),
        el('label', { class: 'qt-pincheck', title: 'Show it as its own button on the project card' },
          el('input', { type: 'checkbox', checked: q.pinned ? true : null,
            onchange: (e) => save(list.map((x, j) => (j === i ? { ...x, pinned: e.target.checked } : x)), e.target.checked ? 'Pinned to the card' : 'Unpinned') }), ' Pin to card'),
        el('button', { type: 'button', class: 'link', onclick: () => swapTo(() => editQuickTask(p, i)) }, 'Edit'),
        armButton('Remove', 'Remove? Click again', () => save(list.filter((x, j) => j !== i), 'Quick task removed'))));
  }) : [el('p', { class: 'meter-empty' }, 'No quick tasks on this project yet.')];
  // Quick tasks saved on other projects can be copied onto this one
  const others = state.data.projects.filter((x) => x.project_id !== p.project_id)
    .flatMap((x) => quickTasksOf(x).map((q) => [x, q])).filter(([, q]) => !list.some((m) => m.task === q.task));
  const borrow = others.length ? el('div', { class: 'row qt-borrow' },
    select('borrow', [['', 'Add one from another project…'], ...others.map(([x, q], k) => [String(k), `${q.task} (${x.display_name})`])]),
    el('button', { type: 'button', class: 'secondary small', onclick: (e) => {
      const k = e.target.closest('.qt-borrow').querySelector('select').value;
      if (k === '') return;
      const [, q] = others[Number(k)];
      save([...list, { ...q, id: `q${Date.now()}`, pinned: false }], 'Quick task added');
    } }, 'Add')) : null;
  showDialog(`Quick tasks: ${p.display_name}`, [
    el('p', { class: 'form-sub' }, 'Saved tasks you can create in one click. Pin one to show it as its own button on the card'),
    ...rows,
    el('div', { class: 'qt-new' }, el('button', { type: 'button', class: 'secondary', onclick: () => swapTo(() => editQuickTask(p, -1)) }, '+ New quick task')),
    borrow,
  ], async () => {}, 'Done');
}

function editQuickTask(p, index) {
  const list = quickTasksOf(p);
  const q = index >= 0 ? list[index] : { icon: 'bolt', priority: 'Medium', est_hours: 0.5, due: 'today' };
  const icons = el('div', { class: 'qt-icons', role: 'radiogroup', 'aria-label': 'Icon' },
    Object.entries(QT_ICONS).map(([k, [label]]) => {
      const lab = el('label', { class: 'qt-icon-pick', title: label },
        el('input', { type: 'radio', name: 'icon', value: k, checked: (q.icon || 'bolt') === k ? true : null }));
      lab.insertAdjacentHTML('beforeend', qtSvg(k, 18));
      return lab;
    }));
  const typeOpts = [['', `Project default (${p.time_type || 'Billable'})`], ...TIME_TYPES.map((x) => [x, x])];
  showDialog(index >= 0 ? 'Edit quick task' : 'New quick task', [
    el('p', { class: 'form-sub' }, p.display_name),
    field('Task title', el('input', { name: 'task', required: true, value: q.task || '', placeholder: 'Starts with an action verb' })),
    field('Notes', el('textarea', { name: 'notes', rows: 3 }, q.notes || ''), 'Saved as the new task\'s description'),
    el('div', { class: 'row' },
      field('Time type', select('time_type', typeOpts, q.time_type || '')),
      el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Estimate'), timeStepper('est_hours', Number(q.est_hours) || 0.5))),
    el('div', { class: 'row' },
      field('Priority', select('priority', [['High', 'High'], ['Medium', 'Medium'], ['Low', 'Low']], q.priority || 'Medium')),
      field('Due date', select('due', [['today', 'The day I run it'], ['', 'No due date']], q.due === '' ? '' : 'today'))),
    field('Short label on the card', el('input', { name: 'label', value: q.label || '', placeholder: 'Defaults to the first few words' })),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Icon'), icons),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'pinned', checked: q.pinned ? true : null }), ' Pin to the project card'),
  ], async (v) => {
    const item = { id: q.id || `q${Date.now()}`, task: v.task.trim(), notes: (v.notes || '').trim(), time_type: v.time_type || '',
      est_hours: Number(v.est_hours) || 0.5, priority: v.priority, due: v.due, icon: v.icon || 'bolt', label: (v.label || '').trim(), pinned: !!v.pinned };
    const next = index >= 0 ? list.map((x, j) => (j === index ? item : x)) : [...list, item];
    await saveQuickTasks(p, next);
  }, index >= 0 ? 'Save quick task' : 'Add quick task', () => openQuickTasks(projectOf(p.project_id) || p));
}

// ---------- client details ----------
// Picking a client chip shows its details card above that client's projects: name, contacts and background notes.
// Collapsed, it's a slim row you can open. Contacts are saved as a JSON list in primary_contacts
// ([{name, role, email, extra}]); older plain text ("Raven, Darcii") still reads as names
const linesOf = (v) => String(v || '').split(/\n+/).map((x) => x.trim()).filter(Boolean);
function contactsOf(c) {
  const raw = String((c || {}).primary_contacts || '').trim();
  if (!raw) return [];
  try { const list = JSON.parse(raw); if (Array.isArray(list)) return list.filter((x) => x && x.name); } catch (e) { /* plain text */ }
  return (linesOf(raw).length > 1 ? linesOf(raw) : raw.split(',')).map((x) => x.trim()).filter(Boolean).map((name) => ({ name }));
}
function clientCard(c) {
  let shut = false;
  try { shut = localStorage.getItem(`pd_client_shut_${c.client}`) === '1'; } catch (e) { shut = false; }
  const contacts = contactsOf(c);
  const notes = linesOf(c.notes);
  const body = el('div', { class: 'client-body' },
    c.relationship ? el('span', { class: 'field-hint' }, `Relationship: ${c.relationship}`) : null,
    contacts.length ? el('div', { class: 'client-section' }, el('span', { class: 'client-label' }, 'Contacts'),
      el('ul', { class: 'client-list' }, contacts.map((x) => el('li', {}, el('strong', {}, x.name),
        [x.role, x.email].filter(Boolean).length ? ` · ${[x.role, x.email].filter(Boolean).join(' · ')}` : '',
        x.extra ? el('span', { class: 'field-hint' }, ` (${x.extra})`) : null)))) : null,
    notes.length ? el('div', { class: 'client-section' }, el('span', { class: 'client-label' }, 'Background and notes'),
      el('ul', { class: 'client-list' }, notes.map((x) => el('li', {}, x))))
      : el('p', { class: 'meter-empty' }, 'No notes yet. Use Edit to add background, contacts and context.'));
  const card = el('article', { class: `client-card${shut ? ' shut' : ''}` });
  const toggle = el('button', { type: 'button', class: 'link', 'aria-expanded': String(!shut) }, shut ? 'Show details' : 'Hide details');
  const flip = () => {
    shut = !shut;
    card.classList.toggle('shut', shut);
    toggle.textContent = shut ? 'Show details' : 'Hide details';
    toggle.setAttribute('aria-expanded', String(!shut));
    try { localStorage.setItem(`pd_client_shut_${c.client}`, shut ? '1' : '0'); } catch (e) { /* per-browser only */ }
  };
  toggle.addEventListener('click', flip);
  card.append(
    el('div', { class: 'client-head' },
      el('h3', { class: 'client-title' }, el('button', { type: 'button', class: 'client-name', onclick: flip }, c.company_name || c.client),
        el('span', { class: 'client-tag' }, 'Client details')),
      el('div', { class: 'client-acts' }, toggle, el('button', { type: 'button', class: 'link', onclick: () => editClient(c) }, 'Edit'))),
    body);
  return card;
}
function contactRow(x = {}) {
  const extra = el('input', { 'data-k': 'extra', value: x.extra || '', placeholder: 'Phone, note, anything else' });
  const extraWrap = el('div', { class: 'contact-extra', hidden: x.extra ? null : true }, extra);
  const row = el('div', { class: 'contact-row' },
    el('div', { class: 'contact-main' },
      el('input', { 'data-k': 'name', value: x.name || '', placeholder: 'Name', 'aria-label': 'Contact name' }),
      el('input', { 'data-k': 'role', value: x.role || '', placeholder: 'Role', 'aria-label': 'Role' }),
      el('input', { 'data-k': 'email', type: 'email', value: x.email || '', placeholder: 'Email', 'aria-label': 'Email' }),
      el('button', { type: 'button', class: 'link', title: 'Add more info', onclick: () => { extraWrap.hidden = false; extra.focus(); } }, '+ Info'),
      el('button', { type: 'button', class: 'link remove', 'aria-label': 'Remove this contact', onclick: () => row.remove() }, '×')),
    extraWrap);
  return row;
}
function editClient(c) {
  const list = el('div', { class: 'contact-list' }, (contactsOf(c).length ? contactsOf(c) : [{}]).map(contactRow));
  showDialog(`Client details: ${c.client}`, [
    el('div', { class: 'row' },
      field('Company name', el('input', { name: 'company_name', value: c.company_name || '' })),
      field('Relationship', el('input', { name: 'relationship', value: c.relationship || '', placeholder: 'Primary, Partner, Internal' }))),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Contacts'), list,
      el('button', { type: 'button', class: 'link', onclick: () => list.append(contactRow()) }, '+ Add another contact')),
    field('Background and notes', el('textarea', { name: 'notes', rows: 10 }, c.notes || ''), 'One point per line; each line shows as a bullet'),
  ], async (v, form) => {
    const contacts = [...form.querySelectorAll('.contact-row')].map((r) => {
      const get = (k) => r.querySelector(`[data-k="${k}"]`).value.trim();
      return { name: get('name'), role: get('role'), email: get('email'), extra: get('extra') };
    }).filter((x) => x.name).map((x) => Object.fromEntries(Object.entries(x).filter(([, val]) => val)));
    await post('session', { action: 'client_save', client: c.client, company_name: v.company_name, relationship: v.relationship,
      primary_contacts: contacts.length ? JSON.stringify(contacts) : '', notes: v.notes });
  }, 'Save client details');
}
