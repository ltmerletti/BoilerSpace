import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseGradescopeAssignments } from '../../extension/lib/gradescope.js';
import { CourseDatabase } from '../lib/database.mjs';
import { Integrations } from '../lib/integrations.mjs';
import { providerRequest } from '../lib/providers.mjs';
import { CourseService } from '../lib/service.mjs';
import { callTool, toolRegistry } from '../lib/tools.mjs';
import { createServer } from '../server.mjs';
import { noSemantics } from './fixtures.mjs';

const now = new Date('2026-11-07T15:00:00Z');
const course = { id: 'gradescope:41', remoteId: '41', courseId: null, name: 'Fixture course', term: 'Fall 2026', url: 'https://www.gradescope.com/courses/41' };
const dashboard = `<table id="assignments-student-table"><tbody>
  <tr><th><a href="/courses/41/assignments/7/submissions/987654321">Late lab</a></th>
      <td class="submissionStatus"><div class="submissionStatus--score">93.75 / 100</div><div>1 Hour, 2 Minutes Late</div><script>PRIVATE_SCORE_SCRIPT</script></td>
      <td><time class="submissionTimeChart--dueDate" datetime="2026-10-30 23:59:00 -0400"></time><time aria-label="Late" datetime="2026-11-04 23:59:00 -0500"></time></td></tr>
  <tr><th><a href="/courses/41/assignments/8">Problem set</a></th>
      <td class="submissionStatus"><div class="submissionStatus--text">Submitted</div><div>PRIVATE_FEEDBACK_TEXT</div></td>
      <td><time class="submissionTimeChart--dueDate" datetime="2026-11-04 23:58:00 -0500"></time></td></tr>
  <tr><th><a href="/courses/41/assignments/9">Exercise</a></th>
      <td class="submissionStatus"><div class="submissionStatus--text">No Submission</div></td>
      <td><time class="submissionTimeChart--dueDate" datetime="2026-11-05 00:01:00 -0500"></time></td></tr>
  <tr><th><a href="/courses/41/assignments/10">Project</a></th>
      <td class="submissionStatus"><div class="submissionStatus--text">Submitted elsewhere (unverified)</div></td><td></td></tr>
</tbody></table>`;

async function fixture(options) {
  const database = new CourseDatabase(':memory:');
  const requests = [];
  let response = () => new Response(dashboard);
  const gradescope = { fetch: async (url, options) => {
    const request = providerRequest('gradescope', url, options);
    requests.push({ url: request.href, method: options.method ?? 'GET' });
    return response();
  } };
  const integrations = new Integrations(database, '/unused', { sessions: { gradescope }, now: () => now });
  const service = new CourseService(database, {}, { integrations, retrieval: noSemantics });
  await integrations.storage.set({ gradescope: {
    status: 'done', lastSyncedAt: '2026-11-01T15:00:00Z',
    courses: [{ ...course, assignments: parseGradescopeAssignments(dashboard, course) }],
  } });
  const tools = toolRegistry(service, options);
  return {
    service, database, requests,
    check: args => callTool(tools, 'check_gradescope_submissions', args),
    setResponse: value => { response = value; },
    close: async () => { await service.close(); database.close(); },
  };
}

test('a live Gradescope check recognizes bounded statuses and keeps student records out of the index', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = await fixture();
  try {
    const writes = () => f.database.db.prepare('SELECT total_changes() AS count').get().count;
    const before = writes();
    const result = await f.check({ sourceId: course.id });
    assert.deepEqual(f.requests, [{ url: course.url, method: 'GET' }]);
    assert.equal(result.sourceId, course.id);
    assert.equal(result.courseUrl, course.url);
    assert.equal(result.checkedAt, now.toISOString());
    assert.equal(result.total, 4);
    assert.equal(result.nextOffset, null);
    const statuses = Object.fromEntries(result.items.map(item => [item.key, [item.submissionStatus, item.reportedLate]]));
    assert.deepEqual(statuses, {
      'gradescope:41:7': ['graded', true], 'gradescope:41:8': ['submitted', null],
      'gradescope:41:9': ['unsubmitted', null], 'gradescope:41:10': ['unknown', null],
    });
    const graded = result.items.find(item => item.key === 'gradescope:41:7');
    assert.equal(graded.url, `${course.url}/assignments/7`);
    assert.equal(graded.dueAt, '2026-10-31T03:59:00.000Z');
    assert.equal(graded.lateDueAt, '2026-11-05T04:59:00.000Z');
    const saved = f.database.get('gradescope');
    assert.ok(saved.courses[0].assignments.every(item => !Object.hasOwn(item, 'submissionStatus')));
    assert.doesNotMatch(JSON.stringify([result, saved, f.database.sources()]), /93\.75|987654321|PRIVATE_|Submitted elsewhere|2 Minutes Late|<table/);
    assert.equal(writes(), before, 'the explicit check never updates the cache or creates an indexing job');
  } finally { await f.close(); }
});

test('scores, lateness and submission links are returned only when details are requested', async () => {
  const f = await fixture();
  try {
    const writes = () => f.database.db.prepare('SELECT total_changes() AS count').get().count;
    const before = writes();
    const plain = await f.check({ sourceId: course.id });
    assert.equal(plain.detailsIncluded, false);
    assert.ok(plain.items.every(item => !['score', 'scoreText', 'lateBy', 'submissionUrl'].some(key => Object.hasOwn(item, key))));

    const detailed = await f.check({ sourceId: course.id, includeDetails: true });
    assert.equal(detailed.detailsIncluded, true);
    const graded = detailed.items.find(item => item.key === 'gradescope:41:7');
    assert.deepEqual(graded.score, { earned: 93.75, possible: 100 });
    assert.equal(graded.scoreText, '93.75 / 100');
    assert.equal(graded.lateBy, '1 Hour, 2 Minutes Late');
    assert.equal(graded.submissionUrl, 'https://www.gradescope.com/courses/41/assignments/7/submissions/987654321');
    const submitted = detailed.items.find(item => item.key === 'gradescope:41:8');
    assert.deepEqual([submitted.score, submitted.scoreText, submitted.lateBy, submitted.submissionUrl], [null, null, null, null]);
    assert.doesNotMatch(JSON.stringify(detailed), /PRIVATE_|<table/);
    const saved = f.database.get('gradescope');
    assert.doesNotMatch(JSON.stringify([saved, f.database.sources()]), /93\.75|987654321/);
    assert.equal(writes(), before, 'detailed checks are not saved either');
  } finally { await f.close(); }
});

test('the include-grades setting returns details by default, and a call can still opt out', async () => {
  const f = await fixture({ includeGrades: true });
  try {
    const detailed = await f.check({ sourceId: course.id });
    assert.equal(detailed.detailsIncluded, true);
    assert.deepEqual(detailed.items.find(item => item.key === 'gradescope:41:7').score, { earned: 93.75, possible: 100 });
    const plain = await f.check({ sourceId: course.id, includeDetails: false });
    assert.equal(plain.detailsIncluded, false);
    assert.ok(plain.items.every(item => !Object.hasOwn(item, 'score')));
  } finally { await f.close(); }
});

test('the include-grades default reads the flag or environment', async () => {
  const { includeGradesByDefault } = await import('../lib/config.mjs');
  assert.equal(includeGradesByDefault(false, undefined), false);
  assert.equal(includeGradesByDefault(false, '0'), false);
  assert.equal(includeGradesByDefault(true, undefined), true);
  for (const value of ['1', 'true', 'YES', 'on']) assert.equal(includeGradesByDefault(false, value), true, value);
});

test('a live Gradescope check narrows by item key or an Eastern normal or late deadline before paginating', async () => {
  const f = await fixture();
  try {
    const scoped = await f.check({ sourceId: course.id, itemKey: 'gradescope:41:8' });
    assert.deepEqual(scoped.items.map(item => item.key), ['gradescope:41:8']);
    const first = await f.check({ sourceId: course.id, dueOn: '2026-11-04', limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    const second = await f.check({ sourceId: course.id, dueOn: '2026-11-04', offset: first.nextOffset, limit: 1 });
    assert.equal(second.total, 2);
    assert.equal(second.nextOffset, null);
    const keys = [...first.items, ...second.items].map(item => item.key).sort();
    assert.deepEqual(keys, ['gradescope:41:7', 'gradescope:41:8']);
    assert.ok(f.requests.every(request => request.url === course.url && request.method === 'GET'));
  } finally { await f.close(); }
});

test('a live Gradescope check requires a known course before making a request', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.check({}), { code: 'invalid-arguments' });
    await assert.rejects(f.check({ sourceId: 'https://other.invalid/courses/41' }), { code: 'invalid-arguments' });
    await assert.rejects(f.check({ sourceId: course.id, dueOn: '2026-02-30' }), { code: 'invalid-arguments' });
    await assert.rejects(f.check({ sourceId: 'gradescope:99' }), { code: 'course-not-found' });
    assert.deepEqual(f.requests, []);
  } finally { await f.close(); }
});

test('the MCP marks a live Gradescope status read as read-only and returns a typed login failure', async () => {
  const f = await fixture();
  f.setResponse(() => new Response('<form id="new_user" action="/login">PRIVATE_LOGIN_FORM</form>'));
  const server = createServer(f.service);
  const client = new Client({ name: 'gradescope-submissions-fixture', version: '1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listing = await client.listTools();
    const tool = listing.tools.find(item => item.name === 'check_gradescope_submissions');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    const reply = await client.callTool({ name: tool.name, arguments: { sourceId: course.id } });
    assert.equal(reply.isError, true);
    const error = JSON.parse(reply.content[0].text);
    assert.equal(error.code, 'sign-in-required');
    assert.equal(error.needsUserLogin, true);
    assert.match(error.nextAction, /--site ed.*piazza.*gradescope/);
    assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_LOGIN_FORM/);
    assert.deepEqual(f.requests, [{ url: course.url, method: 'GET' }]);
  } finally { await client.close(); await server.close(); await f.close(); }
});
