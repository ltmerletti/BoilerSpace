import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CookieJar } from 'tough-cookie';
import { allowedPath, atomicJson, ORIGIN } from '../lib/config.mjs';
import { BrightspaceSession } from '../lib/session.mjs';
import { CourseDatabase } from '../lib/database.mjs';
import { CourseService } from '../lib/service.mjs';
import { listBrightspaceGrades } from '../lib/brightspace-grades.mjs';
import { noSemantics, seed } from './fixtures.mjs';

const grades = '/d2l/api/le/1.96/101/grades';
const gradeItems = `${grades}/values/myGradeValues/`;
const finalGrade = `${grades}/final/values/myGradeValue`;
const gradebook = '/d2l/lms/grades/my_grades/main.d2l?ou=101';
const fixtures = [
  { GradeObjectIdentifier: '1', GradeObjectName: 'Warmup', GradeObjectTypeName: 'Numeric', DisplayedGrade: '0%',
    PointsNumerator: 0, PointsDenominator: 5, WeightedNumerator: 0, WeightedDenominator: 2, PrivateComments: { Text: 'internal-only' }, LastModifiedBy: 'do-not-return' },
  { GradeObjectIdentifier: '2', GradeObjectName: 'Practice', GradeObjectTypeName: 'Numeric', DisplayedGrade: '-',
    PointsNumerator: null, PointsDenominator: 5, WeightedNumerator: null, WeightedDenominator: null },
  { GradeObjectIdentifier: '3', GradeObjectName: 'Attendance', GradeObjectTypeName: 'Text', DisplayedGrade: 'Pass' },
];

async function fixture(respond, run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'boilerspace-grades-'));
  const database = new CourseDatabase(':memory:');
  const requests = [];
  try {
    const jar = new CookieJar();
    await jar.setCookie('grade_session=fixture-only; Secure; HttpOnly; Path=/', ORIGIN);
    await atomicJson(path.join(directory, 'session.json'), { origin: ORIGIN, cookies: await jar.serialize(), generation: 'fixture' });
    seed(database);
    const session = new BrightspaceSession(directory, { fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, ORIGIN);
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.headers.Cookie, 'grade_session=fixture-only');
      assert.equal(options.redirect, 'manual');
      const requestPath = parsed.pathname + parsed.search;
      requests.push(requestPath);
      return respond(requestPath);
    } });
    const service = new CourseService(database, session, { retrieval: noSemantics });
    try { await run({ service, requests, database, session }); } finally { await service.close(); }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('explicit own-grade reads preserve zero, missing and text grades without storing private records', async () => {
  await fixture(route => route === gradeItems ? Response.json(fixtures) : Response.json({
    GradeObjectName: 'Final Calculated Grade', GradeObjectTypeName: 'Numeric', ReleasedDate: '2026-12-16T12:00:00Z',
    DisplayedGrade: '80%', PointsNumerator: 8, PointsDenominator: 10,
  }), async ({ service, requests, database }) => {
    const cached = service.listCourses();
    const grades = await listBrightspaceGrades(service, { courseId: 101, limit: 2 });
    assert.deepEqual(requests.sort(), [gradeItems, finalGrade].sort());
    assert.equal(grades.url, ORIGIN + gradebook);
    assert.equal(grades.itemsStatus, 'available');
    assert.equal(grades.total, 3);
    assert.equal(grades.nextOffset, 2);
    assert.deepEqual(grades.items[0].points, { earned: 0, possible: 5 });
    assert.deepEqual(grades.items[0].weighted, { earned: 0, possible: 2 });
    assert.deepEqual(grades.items[1].points, { earned: null, possible: 5 });
    assert.equal(grades.items[1].weighted, null);
    assert.equal(grades.finalStatus, 'released');
    assert.equal(grades.finalGrade.releasedAt, '2026-12-16T12:00:00.000Z');
    assert.equal(grades.finalGrade.source, 'api');
    const last = await listBrightspaceGrades(service, { courseId: 101, offset: grades.nextOffset });
    assert.equal(last.nextOffset, null);
    assert.equal(last.items[0].displayed, 'Pass');
    assert.equal(last.items[0].points, null);
    assert.deepEqual(service.listCourses(), cached);
    assert.deepEqual(database.jobs(), []);
    assert.doesNotMatch(JSON.stringify(grades), /internal-only|do-not-return/);
  });
});

test('an API value without a release marker is disclosed only through the visible student gradebook', async () => {
  const html = `<html><head><title>Grades - Fixture</title></head><body><form id="d2l_form">
    <h2>Final Calculated Grade</h2><table class="d_FG"><tbody>
    <tr><td><label class="d2l-label">Weight Achieved</label></td></tr><tr><td class="fct_w"><table><tr><td>31.4 / 40</td></tr></table></td></tr>
    <tr><td><label class="d2l-label">Grade</label></td></tr><tr><td class="fct_w">78.5%</td></tr>
    </tbody></table></form></body></html>`;
  for (const visible of [true, false]) {
    await fixture(route => {
      if (route === gradeItems) return Response.json([]);
      if (route === finalGrade) return Response.json({ ReleasedDate: null, PointsNumerator: 987.65, DisplayedGrade: 'not released' });
      assert.equal(route, gradebook);
      return new Response(visible ? html : '<html><head><title>Grades - Fixture</title></head><body><form id="d2l_form"></form></body></html>');
    }, async ({ service, requests }) => {
      const grades = await listBrightspaceGrades(service, { courseId: 101 });
      assert.equal(requests.at(-1), gradebook);
      assert.equal(grades.finalStatus, visible ? 'visible' : 'not_released');
      assert.deepEqual(grades.finalGrade, visible ? {
        name: 'Final Calculated Grade', displayed: '78.5%', points: null,
        weighted: { earned: 31.4, possible: 40 }, releasedAt: null, source: 'student-gradebook',
      } : null);
      assert.doesNotMatch(JSON.stringify(grades), /987\.65|not released/);
    });
  }
});

test('ordinary Brightspace tools, other courses and alternate grade routes remain blocked', async () => {
  await fixture(() => { throw new Error('a blocked request reached the network'); }, async ({ service, requests, session }) => {
    assert.throws(() => allowedPath(gradeItems), { code: 'blocked-request' });
    const standard = await session.client();
    await assert.rejects(standard.getJson(gradeItems), { code: 'blocked-request' });
    await assert.rejects(standard.getText(gradebook), { code: 'blocked-request' });
    const ownGradeClient = await session.client(null, { gradeCourseId: 101 });
    for (const route of [gradeItems.replace('/101/', '/202/'), gradeItems.replace('myGradeValues', '123'), gradebook.replace('ou=101', 'ou=202'), `${gradebook}&user=555`, `https://example.invalid${gradeItems}`]) {
      assert.throws(() => allowedPath(route, { gradeCourseId: 101 }), { code: 'blocked-request' });
      if (route.startsWith('/')) await assert.rejects(ownGradeClient.getJson(route), { code: 'blocked-request' });
    }
    await assert.rejects(listBrightspaceGrades(service, { courseId: 555 }), { code: 'course-not-found' });
    assert.deepEqual(requests, []);
  });
});

test('hidden gradebook headings, tables and grade values never establish a visible final grade', async () => {
  const table = (attribute = '', value = '90%') => `<table class="d_FG" ${attribute}><tbody>
    <tr><td><label class="d2l-label">Grade</label></td></tr><tr><td class="fct_w">${value}</td></tr>
    </tbody></table>`;
  const heading = '<h2>Final Calculated Grade</h2>';
  const hidden = [
    `<div hidden>${heading}${table()}</div>`,
    `<template>${heading}${table()}</template>`,
    `<div inert>${heading}${table()}</div>`,
    heading + table('aria-hidden="true"'),
    heading + table('style="display: none !important"'),
    heading + table('', '<span aria-hidden="true">90%</span>'),
    '<h2 aria-hidden="true">Final Calculated Grade</h2>' + table(),
  ];
  for (const markup of hidden) {
    await fixture(route => {
      if (route === gradeItems) return Response.json([]);
      if (route === finalGrade) return Response.json({ ReleasedDate: null, DisplayedGrade: '95%' });
      assert.equal(route, gradebook);
      return new Response(`<html><head><title>Grades - Fixture</title></head><body><form id="d2l_form">${markup}</form></body></html>`);
    }, async ({ service }) => {
      const result = await listBrightspaceGrades(service, { courseId: 101 });
      assert.equal(result.finalStatus, 'not_released');
      assert.equal(result.finalGrade, null);
    });
  }
});

test('denied and absent grades remain distinguishable and expired login is actionable', async () => {
  await fixture(route => new Response('', { status: route === gradeItems ? 403 : 404 }), async ({ service, requests }) => {
    const result = await listBrightspaceGrades(service, { courseId: 101 });
    assert.equal(result.itemsStatus, 'forbidden');
    assert.equal(result.finalStatus, 'not_available');
    assert.equal(result.finalGrade, null);
    assert.deepEqual(requests.sort(), [gradeItems, finalGrade].sort());
  });
  await fixture(() => new Response('', { status: 401 }), async ({ service }) => {
    await assert.rejects(listBrightspaceGrades(service, { courseId: 101 }), { code: 'sign-in-required' });
  });
});
