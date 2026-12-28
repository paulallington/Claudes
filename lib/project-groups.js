// Projects that sit together in the sidebar. A project is in the group it was put in ("group"), or else in the one its name
// starts with, so AP-Finance and AP-Assistant are both in "AP". One project can be its group's main one ("groupMain"): it's
// shown at the top, in place of the group's heading, with the rest under it. Pinned and unpinned projects are drawn apart, so
// the halves of a group that's in both are moved apart too.

/** The group a project is in, or null. Being in a group by itself counts, but isn't shown as one. */
function groupKey(project) {
  if (!project || project.ungrouped) return null;
  if (typeof project.group === 'string' && project.group.trim()) return project.group.trim();
  const name = project.name || '';
  if (!name) return null;
  return name.slice(0, Math.max(0, name.indexOf('-'))).trim() || name;
}

/** Whether two projects are drawn in the same group. */
function drawnTogether(a, b) {
  return groupKey(a) !== null && groupKey(a) === groupKey(b) && !!a.pinned === !!b.pinned;
}

/** The groups of two or more, in the order they appear. */
function groupNames(projects) {
  const counts = new Map();
  projects.forEach((p) => { const k = groupKey(p); if (k) counts.set(k, (counts.get(k) || 0) + 1); });
  return [...counts].filter((c) => c[1] > 1).map((c) => c[0]);
}

/** The main project among these members, or null. Only the first counts if there's more than one. */
function mainOf(members) {
  return members.find((p) => p.groupMain === true) || null;
}

/** Puts a project in a group, next to the others: in its pinned half or the other one if `pinned` says, or else staying as it is when that half is there. Changes the list and the project; returns whether anything changed. */
function joinGroup(projects, project, key, pinned) {
  if (projects.indexOf(project) < 0 || !key || groupKey(project) === key) return false;
  delete project.ungrouped;
  delete project.groupMain;
  delete project.group;
  if (groupKey(project) !== key) project.group = key;
  const members = projects.filter((p) => p !== project && groupKey(p) === key);
  if (typeof pinned === 'boolean') project.pinned = pinned;
  else if (members.length && !members.some((p) => drawnTogether(p, project))) project.pinned = !project.pinned;
  const others = members.filter((p) => drawnTogether(p, project));
  if (others.length) {
    projects.splice(projects.indexOf(project), 1);
    projects.splice(projects.indexOf(others[others.length - 1]) + 1, 0, project);
  }
  return true;
}

/** Takes a project out of its group, whether it was put there or its name did it. */
function leaveGroup(project) {
  delete project.group;
  delete project.groupMain;
  project.ungrouped = true;
}

/** Makes a project its group's main one and puts it first, or with `on` false, no longer that. */
function setMain(projects, project, on) {
  delete project.groupMain;
  if (!on) return;
  projects.forEach((p) => { if (groupKey(p) === groupKey(project)) delete p.groupMain; });
  project.groupMain = true;
  const first = projects.findIndex((p) => drawnTogether(p, project));
  projects.splice(projects.indexOf(project), 1);
  projects.splice(first, 0, project);
}

/**
 * Moves what's being dragged to where it was dropped: after the target when it came from above, before it when from below.
 * A whole group moves together. When a whole group is dropped on a project in another group, it goes past all of that group, so
 * it never lands inside one. Returns whether anything moved.
 */
function moveTo(projects, dragged, target, wholeGroup) {
  if (dragged === target || (wholeGroup && drawnTogether(dragged, target))) return false;
  if (projects.indexOf(dragged) < 0 || projects.indexOf(target) < 0) return false;
  const moving = wholeGroup ? projects.filter((p) => p === dragged || drawnTogether(p, dragged)) : [dragged];
  // A group is drawn all together where its first project is, so that's the order a whole group moves in.
  const heads = projects.map((p) => projects.find((q) => q === p || drawnTogether(q, p)));
  const seen = wholeGroup ? projects.filter((p, i) => heads[i] === p).flatMap((h) => projects.filter((_, i) => heads[i] === h)) : projects.slice();
  const down = seen.indexOf(dragged) < seen.indexOf(target);
  const rest = seen.filter((p) => moving.indexOf(p) < 0);
  const block = wholeGroup ? rest.filter((p) => p === target || drawnTogether(p, target)) : [target];
  const at = down ? rest.indexOf(block[block.length - 1]) + 1 : rest.indexOf(block[0]);
  rest.splice(at, 0, ...moving);
  const moved = rest.some((p, i) => p !== projects[i]);
  projects.splice(0, projects.length, ...rest);
  return moved;
}

/**
 * What to save when a pop-out window sends its settings. It only shows one project, and its copy of the rest may be old, so
 * that project's own settings are all it can change: not the others, their order, or how they're grouped, named and pinned.
 */
function fromPopout(current, incoming, path) {
  // Read from a backup, because the file was busy: older than what the pop-out has.
  if (!current || current._recovered || !Array.isArray(current.projects) || !current.projects.length) return incoming;
  const sent = ((incoming && incoming.projects) || []).find((p) => p && p.path === path);
  const projects = current.projects.map((p) => {
    if (!sent || p.path !== path) return p;
    const own = Object.assign({}, sent);
    ['name', 'pinned', 'hidden', 'ungrouped', 'group', 'groupMain', 'passOn'].forEach((k) => { if (k in p) own[k] = p[k]; else delete own[k]; });
    return own;
  });
  const saved = Object.assign({}, incoming, { projects });
  ['activeProjectIndex', 'collapsedGroups', 'unpinnedCollapsed', 'projectSortMode'].forEach((k) => { if (k in current) saved[k] = current[k]; else delete saved[k]; });
  return saved;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { groupKey, groupNames, mainOf, joinGroup, leaveGroup, setMain, moveTo, fromPopout };
}
if (typeof window !== 'undefined') {
  window.ProjectGroups = { groupKey, groupNames, mainOf, joinGroup, leaveGroup, setMain, moveTo, fromPopout };
}
