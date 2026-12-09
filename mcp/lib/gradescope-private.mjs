import { htmlToText } from '../../extension/lib/extract.js';
import { GRADESCOPE_ORIGIN, parseGradescopeAssignments } from '../../extension/lib/gradescope.js';
import { fetchGradescopePage } from '../../extension/lib/gradescope-sync.js';
import { DOMParser } from '../../extension/vendor/linkedom/worker.js';
import { CompanionError } from './errors.mjs';

const assignmentPath = /^\/courses\/(\d+)\/assignments\/(\d+)(?:\/|$)/;
const submissionPath = /^\/courses\/(\d+)\/assignments\/(\d+)\/submissions\/(\d+)$/;
const list = value => Array.isArray(value) ? value : [];

function points(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/^−/, '-');
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(normalized)) return null;
  const result = Number(normalized.replaceAll(',', ''));
  return Number.isFinite(result) ? result : null;
}

function scoreFromRow(row) {
  const cell = row.querySelector('td.submissionStatus .submissionStatus--score');
  if (!cell || cell.closest('[hidden], [aria-hidden="true"], .hidden, .is-hidden')) return { pointsEarned: null, pointsPossible: null };
  const scoreParts = cell.textContent.split('/');
  if (scoreParts.length !== 2) return { pointsEarned: null, pointsPossible: null };
  const [pointsEarned, pointsPossible] = scoreParts.map(points);
  return pointsEarned === null || pointsPossible === null ? { pointsEarned: null, pointsPossible: null } : { pointsEarned, pointsPossible };
}

function assignmentsWithScores(html, course) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows = new Map();
  for (const row of doc.querySelectorAll('#assignments-student-table tbody tr')) {
    const href = row.querySelector('th a[href]')?.getAttribute('href');
    const match = assignmentPath.exec(href ?? '');
    if (match?.[1] === course.remoteId) rows.set(match[2], { href, ...scoreFromRow(row) });
  }
  // Keep the deadline reader's assignment keys and canonical links, but keep scores
  // and submission links in this live call instead of the assignment index.
  return parseGradescopeAssignments(html, course).map(assignment => {
    const row = rows.get(assignment.assignmentId);
    return { key: assignment.key, title: assignment.title, url: assignment.url,
      pointsEarned: row?.pointsEarned ?? null, pointsPossible: row?.pointsPossible ?? null, href: row?.href };
  });
}

async function liveCourse(service, sourceId) {
  const enrolled = service.database.get('gradescope')?.courses.find(course => course.id === sourceId);
  if (!enrolled || !/^\d{1,20}$/.test(enrolled.remoteId) || sourceId !== 'gradescope:' + enrolled.remoteId) {
    throw new CompanionError('course-not-found', 'Choose a connected Gradescope course from list_gradescope_assignments.');
  }
  const route = '/courses/' + enrolled.remoteId;
  const courseUrl = GRADESCOPE_ORIGIN + route;
  const session = service.integrations.session('gradescope');
  try {
    const html = await fetchGradescopePage(route, (url, options) => session.fetch(url, options));
    return { session, courseUrl, assignments: assignmentsWithScores(html, { ...enrolled, url: courseUrl }) };
  } catch (error) {
    if (error instanceof CompanionError || error.name === 'AbortError' || error.name === 'TimeoutError') throw error;
    if (error.needsReconnect) throw new CompanionError('sign-in-required', 'Run login --site gradescope to renew the companion session.');
    throw new CompanionError('gradescope-unavailable', 'The live student Gradescope dashboard could not be read.');
  }
}

function selectAssignment(assignments, itemKey) {
  const item = assignments.find(assignment => assignment.key === itemKey);
  if (!item) throw new CompanionError('assignment-not-found', 'The assignment was not on the live dashboard for this course. Refresh the Gradescope assignment list.');
  return item;
}

function paginate(items, offset, limit) {
  return { items: items.slice(offset, offset + limit), total: items.length, nextOffset: offset + limit < items.length ? offset + limit : null };
}

async function viewFeedback(session, path, assignmentId, submissionId) {
  const res = await session.fetch(GRADESCOPE_ORIGIN + path, {
    gradescopeFeedbackPath: path, headers: { Accept: 'text/html' },
  });
  if (res.status === 401) throw new CompanionError('sign-in-required', 'Run login --site gradescope to renew the companion session.');
  if (!res.ok) throw new CompanionError('feedback-unavailable', 'The released Gradescope feedback view could not be opened.');
  const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
  if (doc.querySelector('form#new_user, form#login, form[action="/login"]')) {
    throw new CompanionError('sign-in-required', 'Run login --site gradescope to renew the companion session.');
  }
  const reactProps = doc.querySelector('[data-react-class="AssignmentSubmissionViewer"]')?.getAttribute('data-react-props');
  let view;
  try { view = JSON.parse(reactProps); }
  catch { /* The student viewer was not recognizable. */ }
  if (!view || String(view.assignment?.id) !== assignmentId || String(view.assignment_submission?.id) !== submissionId) {
    throw new CompanionError('feedback-unavailable', 'Gradescope did not return the expected student submission viewer.');
  }
  if (view.grades_visible !== true) {
    throw new CompanionError('feedback-not-released', 'Gradescope did not release feedback for this submission.');
  }
  return view;
}

function feedbackText(value) {
  if (typeof value !== 'string') return null;
  const text = (/<\/?[a-z][\w-]*(?:\s|\/?>)/i.test(value) ? htmlToText(value) : value.trim()).trim();
  return text ? text.slice(0, 2000) : null;
}

function questionLabel(question) {
  const label = String(question?.full_index ?? question?.index ?? '');
  return /^\d{1,4}(?:[a-z.]|\d){0,12}$/i.test(label) ? label : null;
}

function rubricIsVisible(item, visibility) {
  if (visibility === 'show_all_rubric_items') return true;
  if (visibility === 'show_only_applied_rubric_items') return item.present === true;
  return false;
}

function feedbackItems(view) {
  const questions = new Map(list(view.questions).map(question => [question.id, question]));
  const submissions = new Map(list(view.question_submissions).map(entry => [entry.id, entry]));
  const visibility = view.assignment.rubric_visibility_setting;
  const items = [];
  for (const submission of submissions.values()) {
    const question = questions.get(submission.question_id);
    const label = questionLabel(question);
    const pointsEarned = points(submission.score);
    if (label && pointsEarned !== null) items.push({ kind: 'question_grade', question: label, pointsEarned, pointsPossible: points(question.weight) });
    for (const annotation of list(submission.annotations)) {
      const text = feedbackText(annotation.content);
      if (text) items.push({ kind: 'annotation', question: label, text,
        page: Number.isInteger(annotation.page_number) && annotation.page_number > 0 ? annotation.page_number : null });
    }
  }
  for (const item of list(view.rubric_items)) {
    const question = questions.get(item.question_id);
    if (!rubricIsVisible(item, visibility)) continue;
    const text = feedbackText(item.description);
    if (text) items.push({ kind: 'rubric_item', question: questionLabel(question), text, points: points(item.weight), applied: item.present === true });
  }
  for (const response of list(view.regrade_requests)) {
    if (response.completed !== true) continue;
    const text = feedbackText(response.staff_comment);
    const submission = submissions.get(response.question_submission_id);
    if (text) items.push({ kind: 'regrade_response', question: questionLabel(questions.get(submission?.question_id)), text });
  }
  return items;
}

export async function readGradescopeFeedback(service, { sourceId, itemKey, offset = 0, limit = 30 }) {
  const { session, courseUrl, assignments } = await liveCourse(service, sourceId);
  const { href, ...assignment } = selectAssignment(assignments, itemKey);
  const match = submissionPath.exec(href ?? '');
  if (assignment.pointsEarned === null || !match || sourceId !== 'gradescope:' + match[1] ||
    itemKey !== sourceId + ':' + match[2]) {
    throw new CompanionError('feedback-not-released', 'The live dashboard has no graded student feedback link for this assignment.');
  }
  const view = await viewFeedback(session, href, match[2], match[3]);
  const visibility = view.assignment.rubric_visibility_setting;
  const rubricVisibility = ['show_all_rubric_items', 'show_only_applied_rubric_items', 'hide_all_rubric_items'].includes(visibility) ? visibility : 'unknown';
  return { sourceId, courseUrl, assignment, checkedAt: new Date().toISOString(),
    rubricVisibility, ...paginate(feedbackItems(view), offset, limit) };
}
