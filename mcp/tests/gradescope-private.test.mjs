import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGradescopeFeedback } from '../lib/gradescope-private.mjs';
import { providerRequest } from '../lib/providers.mjs';

const sourceId = 'gradescope:17';
const origin = 'https://www.gradescope.com';
const coursePath = '/courses/17';
const assignmentPath = coursePath + '/assignments/31';
const gradePath = assignmentPath + '/submissions/20804374';
const itemKey = sourceId + ':31';

function row(title, href, score, hidden = false) {
  return '<tr><th><a href="' + href + '">' + title + '</a></th><td class="submissionStatus">' +
    (score === null ? '<div class="submissionStatus--text">Submitted</div>' :
      '<div class="submissionStatus--score"' + (hidden ? ' hidden' : '') + '>' + score + '</div>') +
    '</td></tr>';
}

const dashboard = '<table id="assignments-student-table"><tbody>' +
  row('Exam', gradePath, '0 / 10') +
  row('Bonus', coursePath + '/assignments/32/submissions/20804375', '12.5 / 10') +
  row('Pending', coursePath + '/assignments/33/submissions/20804376', null) +
  row('Withheld', coursePath + '/assignments/34/submissions/20804377', '9 / 10', true) +
  row('Penalty', coursePath + '/assignments/35/submissions/20804378', '−1 / 22') +
  '</tbody></table>';

function viewer({ visible = true, visibility = 'show_only_applied_rubric_items', submissionId = 20804374 } = {}) {
  const data = {
    assignment: { id: 31, rubric_visibility_setting: visibility },
    assignment_submission: { id: submissionId, score: '0', uploaded_by_user_id: 8181 },
    grades_visible: visible,
    questions: [
      { id: 43, full_index: '1', title: 'PRIVATE_QUESTION', weight: '10', scoring_type: 'positive' },
      { id: 44, full_index: '2', title: 'PRIVATE_QUESTION', weight: '2', scoring_type: 'negative' },
    ],
    question_submissions: [{ id: 51, question_id: 43, score: '0', answers: { value: 'PRIVATE_ANSWER' }, annotations: [
      { id: 810, content: '<p>Check your setup.</p><script>PRIVATE_SCRIPT</script>', page_number: 2, coordinates: [4, 10], links: ['PRIVATE_LINK'] },
      { id: 811, content: '', page_number: 3, coordinates: [7, 20] },
    ] }],
    rubric_items: [
      { question_id: 43, description: 'Applied criterion', weight: '-2', present: true },
      { question_id: 43, description: 'Unapplied positive criterion', weight: '2', present: false },
      { question_id: 44, description: 'Unapplied negative criterion', weight: '-1', present: false },
    ],
    pdf_attachment: { url: 'https://files.invalid/PRIVATE_SCAN' },
    regrade_requests: [
      { completed: true, question_submission_id: 51, staff_comment: 'Instructor explained the rubric.', student_comment: 'PRIVATE_STUDENT_MESSAGE' },
      { completed: false, question_submission_id: 51, staff_comment: 'PRIVATE_PENDING_REPLY' },
    ],
  };
  const props = JSON.stringify(data).replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return '<div data-react-class="AssignmentSubmissionViewer" data-react-props="' + props + '"></div>';
}

function fixture({ courseHtml = dashboard, feedbackHtml = viewer(), feedbackStatus = 200 } = {}) {
  const calls = [];
  const session = { fetch: async (href, options) => {
    const url = providerRequest('gradescope', href, options);
    calls.push(url.pathname);
    if (url.pathname === coursePath) return new Response(courseHtml);
    assert.equal(url.pathname, gradePath);
    assert.equal(options.headers.Accept, 'text/html');
    return new Response(feedbackHtml, { status: feedbackStatus });
  } };
  return { calls, service: {
    database: { get: key => {
      assert.equal(key, 'gradescope');
      return { courses: [{ id: sourceId, remoteId: '17', url: origin + coursePath }] };
    } },
    integrations: { session: site => {
      assert.equal(site, 'gradescope');
      return session;
    } },
  } };
}

test('released feedback returns only selected text fields, visible rubric items and closed instructor responses', async () => {
  const { calls, service } = fixture();
  const result = await readGradescopeFeedback(service, { sourceId, itemKey, limit: 2 });
  assert.deepEqual(calls, [coursePath, gradePath]);
  assert.equal(result.assignment.pointsEarned, 0);
  assert.equal(result.assignment.url, origin + assignmentPath);
  assert.equal(result.nextOffset, 2);
  assert.deepEqual(result.items, [
    { kind: 'question_grade', question: '1', pointsEarned: 0, pointsPossible: 10 },
    { kind: 'annotation', question: '1', text: 'Check your setup.', page: 2 },
  ]);
  const rest = await readGradescopeFeedback(service, { sourceId, itemKey, offset: 2 });
  assert.equal(rest.nextOffset, null);
  assert.equal(result.total, 4);
  assert.equal(rest.items.find(item => item.kind === 'regrade_response').text, 'Instructor explained the rubric.');
  assert.equal(rest.items.find(item => item.kind === 'rubric_item').applied, true);
  assert.doesNotMatch(JSON.stringify([result, rest]), /PRIVATE_|20804374|8181|Unapplied|\/submissions\//);
});

test('feedback honors all supported instructor visibility settings and hides unknown settings', async () => {
  for (const [visibility, expected] of [
    ['show_all_rubric_items', 3],
    ['hide_all_rubric_items', 0],
    ['show_only_applied_rubric_items', 1],
    ['unexpected_setting', 0],
  ]) {
    const { service } = fixture({ feedbackHtml: viewer({ visibility }) });
    const result = await readGradescopeFeedback(service, { sourceId, itemKey });
    assert.equal(result.rubricVisibility, visibility === 'unexpected_setting' ? 'unknown' : visibility);
    assert.equal(result.items.filter(item => item.kind === 'rubric_item').length, expected);
    assert.ok(result.items.some(item => item.kind === 'annotation'));
  }
});

test('feedback rejects ungraded and foreign links before opening them, and validates release on the viewer', async () => {
  const { calls, service } = fixture();
  await assert.rejects(readGradescopeFeedback(service, { sourceId: 'gradescope:99', itemKey: 'gradescope:99:1' }), { code: 'course-not-found' });
  assert.deepEqual(calls, []);
  await assert.rejects(readGradescopeFeedback(service, { sourceId, itemKey: sourceId + ':33' }), { code: 'feedback-not-released' });
  await assert.rejects(readGradescopeFeedback(service, { sourceId, itemKey: sourceId + ':34' }), { code: 'feedback-not-released' });
  assert.deepEqual(calls, [coursePath, coursePath]);
  const forged = fixture({ courseHtml: dashboard.replace(gradePath, 'https://foreign.invalid' + gradePath) });
  await assert.rejects(readGradescopeFeedback(forged.service, { sourceId, itemKey }), { code: 'assignment-not-found' });
  assert.deepEqual(forged.calls, [coursePath]);
  await assert.rejects(readGradescopeFeedback(fixture({ feedbackHtml: viewer({ visible: false }) }).service, { sourceId, itemKey }), { code: 'feedback-not-released' });
  await assert.rejects(readGradescopeFeedback(fixture({ feedbackHtml: viewer({ submissionId: 1 }) }).service, { sourceId, itemKey }), { code: 'feedback-unavailable' });
  await assert.rejects(readGradescopeFeedback(fixture({ feedbackHtml: '<form id="new_user" action="/login"></form>' }).service, { sourceId, itemKey }), { code: 'sign-in-required' });
  await assert.rejects(readGradescopeFeedback(fixture({ feedbackHtml: 'forbidden', feedbackStatus: 403 }).service, { sourceId, itemKey }), { code: 'feedback-unavailable' });
});

test('transport allows only the exact authorized Gradescope feedback URL and never write, query or download routes', () => {
  const request = (url, options) => providerRequest('gradescope', url, options);
  const options = { gradescopeFeedbackPath: gradePath };
  assert.equal(request(origin + gradePath, options).pathname, gradePath);
  for (const [url, opts] of [
    [origin + gradePath, {}], [origin + gradePath, { gradescopeFeedbackPath: gradePath + '1' }],
    [origin + gradePath, { ...options, method: 'POST' }], [origin + gradePath, { ...options, body: '{}' }],
    [origin + gradePath + '?download=true', options], [origin + gradePath + '#question', options],
    [origin + gradePath + '/download', { gradescopeFeedbackPath: gradePath + '/download' }],
    [origin + gradePath + '/regrade_requests', { gradescopeFeedbackPath: gradePath + '/regrade_requests' }],
    ['https://foreign.invalid' + gradePath, options],
  ]) assert.throws(() => request(url, opts), { code: 'blocked-request' });
});
