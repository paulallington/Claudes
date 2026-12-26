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
  const i = name.indexOf('-');
  return i <= 0 ? name : name.slice(0, i);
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

/** Puts a project in a group, next to the others. Changes the list and the project; returns whether anything changed. */
function joinGroup(projects, project, key) {
  if (projects.indexOf(project) < 0 || !key || groupKey(project) === key) return false;
  delete project.ungrouped;
  delete project.groupMain;
  delete project.group;
  if (groupKey(project) !== key) project.group = key;
  const others = projects.filter((p) => p !== project && drawnTogether(p, project));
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
  projects.forEach((p) => { if (groupKey(p) === groupKey(project)) delete p.groupMain; });
  if (!on) return;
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
  const from = projects.indexOf(dragged), to = projects.indexOf(target);
  if (from < 0 || to < 0) return false;
  const moving = wholeGroup ? projects.filter((p) => p === dragged || drawnTogether(p, dragged)) : [dragged];
  const down = from < to;
  const rest = projects.filter((p) => moving.indexOf(p) < 0);
  const block = wholeGroup ? rest.filter((p) => p === target || drawnTogether(p, target)) : [target];
  const at = down ? rest.indexOf(block[block.length - 1]) + 1 : rest.indexOf(block[0]);
  rest.splice(at, 0, ...moving);
  const moved = rest.some((p, i) => p !== projects[i]);
  projects.splice(0, projects.length, ...rest);
  return moved;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { groupKey, groupNames, mainOf, joinGroup, leaveGroup, setMain, moveTo };
}
if (typeof window !== 'undefined') {
  window.ProjectGroups = { groupKey, groupNames, mainOf, joinGroup, leaveGroup, setMain, moveTo };
}
