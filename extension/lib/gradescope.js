import { dueDisplay, isValidDate, isValidTime } from './dates.js';
import { DOMParser } from '../vendor/linkedom/worker.js';
import { matchDiscussionCourse } from './discussions.js';

export const GRADESCOPE_ORIGIN = 'https://www.gradescope.com';
export const GRADESCOPE_SITES = ['https://www.gradescope.com/*'];
export const GRADESCOPE_REFRESH_MS = 20 * 60_000;

// Parse only course headings, assignment headings and date elements. Never use
// a row's textContent: its submission-status cell can contain a student's score.
function stripPrivateElements(doc) {
  for (const node of doc.querySelectorAll('.submissionStatus, [class*="--score"], [class*="--grade"], script, style, input, textarea')) node.remove();
}

function documentFromHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  stripPrivateElements(doc);
  return doc;
}
const text = node => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

export function gradescopeDate(value) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2}):?(\d{2})$/.exec(value ?? '');
  if (!match || !isValidDate(match[1]) || !isValidTime(match[2].slice(0, 5)) || Number(match[2].slice(6)) > 59) return null;
  const iso = `${match[1]}T${match[2]}${match[3]}:${match[4]}`;
  return Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString() : null;
}

export function parseGradescopeCourses(html) {
  const doc = documentFromHtml(html);
  if (!doc.querySelector('.courseList')) throw new Error('Gradescope did not return the course list. Sign in to Gradescope and reconnect.');
  return [...doc.querySelectorAll('.courseList a.courseBox[href]')].flatMap(anchor => {
    const id = /^\/courses\/(\d+)\/?$/.exec(anchor.getAttribute('href'))?.[1];
    if (!id) return [];
    const name = text(anchor.querySelector('.courseBox--shortname'));
    if (!name) return [];
    const group = anchor.closest('.courseList--coursesForTerm');
    const term = group?.previousElementSibling?.matches('.courseList--term') ? text(group.previousElementSibling) : '';
    return [{ id: `gradescope:${id}`, remoteId: id, name, title: text(anchor.querySelector('.courseBox--name')), term, url: `${GRADESCOPE_ORIGIN}/courses/${id}` }];
  });
}

export function linkGradescopeCourse(course, courses) {
  if (course.linkOrigin !== 'manual') {
    course.courseId = matchDiscussionCourse({ name: `${course.name} ${course.title ?? ''} ${course.term ?? ''}` }, courses);
    course.linkOrigin = 'automatic';
  }
  return course;
}

export function currentGradescopeCourse(course, courses, now = new Date()) {
  const term = /\b(Fall|Spring|Summer|Winter)\s+(20\d{2})\b/i.exec(course.term);
  if (!term) return Boolean(matchDiscussionCourse({ name: `${course.name} ${course.title ?? ''}` }, courses));
  const month = now.getMonth();
  const season = month < 5 ? 'spring' : month < 7 ? 'summer' : 'fall';
  return Number(term[2]) === now.getFullYear() && term[1].toLowerCase() === season;
}

function assignmentRows(doc) {
  const table = doc.querySelector('#assignments-student-table');
  if (!table) throw new Error('Gradescope did not return the student assignment list. Saved assignments have been kept.');
  return [...table.querySelectorAll('tbody tr')];
}

function assignmentsFromRows(rows, course, statuses) {
  return rows.flatMap((row, index) => {
    const heading = row.querySelector('th');
    const title = text(heading);
    if (!title || row.querySelector('.dataTables_empty')) return [];
    const href = heading?.querySelector('a[href]')?.getAttribute('href');
    const match = /^\/courses\/(\d+)\/assignments\/(\d+)(?:\/|$)/.exec(href ?? '');
    const assignmentId = match?.[1] === course.remoteId ? match[2] : null;
    const dates = [...row.querySelectorAll('time[datetime]')];
    const late = node => /^late\b/i.test(node.getAttribute('aria-label') ?? '') || /^late\b/i.test(text(node));
    const due = dates.find(node => node.classList.contains('submissionTimeChart--dueDate') && !late(node));
    const release = dates.find(node => node.classList.contains('submissionTimeChart--releaseDate'));
    const lateDue = dates.find(late);
    return [{
      key: `${course.id}:${assignmentId ?? `title-${encodeURIComponent(title)}`}`,
      assignmentId, sourceId: course.id, courseId: course.courseId ?? null, title,
      url: assignmentId ? `${course.url}/assignments/${assignmentId}` : course.url,
      dueAt: gradescopeDate(due?.getAttribute('datetime')),
      releaseAt: gradescopeDate(release?.getAttribute('datetime')),
      lateDueAt: gradescopeDate(lateDue?.getAttribute('datetime')),
      ...statuses?.[index],
    }];
  });
}

export function parseGradescopeAssignments(html, course) {
  return assignmentsFromRows(assignmentRows(documentFromHtml(html)), course);
}

function dashboardSubmissionStatus(row, details) {
  const cell = row.querySelector('td.submissionStatus');
  const label = text(cell?.querySelector('.submissionStatus--text')).toLowerCase();
  const scoreMarker = cell?.querySelector('.submissionStatus--score:not([hidden])');
  let submissionStatus = 'unknown';
  if (label === 'no submission') submissionStatus = 'unsubmitted';
  else if (scoreMarker) submissionStatus = 'graded';
  else if (label === 'submitted') submissionStatus = 'submitted';

  // The dashboard reports relative lateness in a separate line, without an absolute receipt time.
  const lateLabel = (submissionStatus === 'submitted' || submissionStatus === 'graded')
    ? [...(cell?.children ?? [])].find(node => node.localName === 'div' && !node.className
      && /^(?:\d+ (?:days?|hours?|minutes?|seconds?),? )+late$/i.test(text(node)))
    : null;
  const status = { submissionStatus, reportedLate: lateLabel ? true : null };
  if (!details) return status;

  // Only an explicit details request returns the displayed score, lateness and submission link.
  const scoreText = text(scoreMarker) || null;
  const score = /^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(scoreText ?? '');
  const href = row.querySelector('th a[href]')?.getAttribute('href') ?? '';
  return { ...status,
    score: score ? { earned: Number(score[1]), possible: Number(score[2]) } : null, scoreText,
    lateBy: lateLabel ? text(lateLabel) : null,
    submissionUrl: /^\/courses\/\d+\/assignments\/\d+\/submissions\/\d+\/?$/.test(href) ? `${GRADESCOPE_ORIGIN}${href}` : null };
}

// Used only by the companion's on-demand check. The sync parser always strips statuses.
export function parseGradescopeSubmissionStatuses(html, course, { details = false } = {}) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows = assignmentRows(doc);
  const statuses = rows.map(row => dashboardSubmissionStatus(row, details));
  stripPrivateElements(doc);
  return assignmentsFromRows(rows, course, statuses);
}

export function gradescopeAssignments(data, courseId = null) {
  return (data?.courses ?? []).filter(course => !courseId || course.courseId === courseId)
    .flatMap(course => (course.assignments ?? []).map(item => ({ ...item, courseId: course.courseId ?? null, courseName: course.name })));
}

export function gradescopeDocuments(data) {
  return gradescopeAssignments(data).map(item => ({
    id: item.key, item_key: item.key, courseId: item.courseId, kind: 'assignment', title: item.title,
    label: `Gradescope · ${item.courseName}: ${item.title}`, url: item.url,
    text: `${item.title}\n${item.dueAt ? `Due: ${dueDisplay(item.dueAt)}` : 'No due date published.'}${item.lateDueAt ? `\nLate submissions until: ${dueDisplay(item.lateDueAt)}` : ''}`,
  }));
}

export async function gradescopeRequest(action, args = {}) {
  const response = await chrome.runtime.sendMessage({ type: 'boilerspace-gradescope', action, ...args });
  if (!response?.ok) throw Object.assign(new Error(response?.error ?? 'The Gradescope reader did not respond.'), { needsReconnect: response?.needsReconnect });
  return response.data;
}
