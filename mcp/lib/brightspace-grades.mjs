import { isoOrNull, normalizeGrade } from '../../extension/lib/brightspace.js';
import { parseHTML } from '../../extension/vendor/linkedom/worker.js';
import { ORIGIN } from './config.mjs';
import { CompanionError } from './errors.mjs';

const gradeText = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : null;
const finiteNumber = value => Number.isFinite(value) ? value : null;

function gradePoints(numerator, denominator) {
  const earned = finiteNumber(numerator);
  const possible = finiteNumber(denominator);
  return earned === null && possible === null ? null : { earned, possible };
}

function ownGrade(value) {
  const normalized = normalizeGrade(value);
  return {
    id: Number.isSafeInteger(value.GradeObjectIdentifier) ? String(value.GradeObjectIdentifier) : gradeText(value.GradeObjectIdentifier),
    name: gradeText(normalized.name),
    type: gradeText(value.GradeObjectTypeName),
    displayed: gradeText(normalized.displayed),
    points: gradePoints(value.PointsNumerator, value.PointsDenominator),
    weighted: gradePoints(value.WeightedNumerator, value.WeightedDenominator),
    lastModified: normalized.lastModified,
  };
}

function displayedPoints(value) {
  const numbers = /^(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)$/.exec(value ?? '');
  return numbers ? gradePoints(Number(numbers[1]), Number(numbers[2])) : null;
}

function visibleFinalGrade(html) {
  const { document } = parseHTML(html);
  if (!document?.querySelector('form#d2l_form') || !/^\s*Grades(?:\s|$)/i.test(document.title)) {
    throw new CompanionError('invalid-response', 'Brightspace did not return the student gradebook page.');
  }
  // Preserve sibling positions so an unrelated table cannot take the place of a hidden one.
  for (const hidden of document.querySelectorAll('template, script, style, [hidden], [aria-hidden="true"], [inert]')) hidden.replaceChildren();
  for (const styled of document.querySelectorAll('[style]')) {
    if (/(?:^|;)\s*(?:display\s*:\s*none\b|visibility\s*:\s*(?:hidden|collapse)\b)/i.test(styled.getAttribute('style'))) styled.replaceChildren();
  }
  // Only an explicitly labeled final-grade table on the signed-in student page is evidence of a visible final grade.
  for (const name of ['Final Adjusted Grade', 'Final Calculated Grade']) {
    const heading = [...document.querySelectorAll('h2')].find(candidate => candidate.textContent.trim() === name);
    const table = heading?.nextElementSibling;
    if (!table?.matches('table.d_FG')) continue;
    const fields = new Map([...table.querySelectorAll('label.d2l-label')].map(label => [
      label.textContent.trim(), gradeText(label.closest('tr')?.nextElementSibling?.querySelector('td.fct_w')?.textContent),
    ]));
    const grade = fields.get('Grade');
    const displayed = grade && !/^[-–—]+$/.test(grade) ? grade : null;
    const points = displayedPoints(fields.get('Points') ?? fields.get('Points Achieved'));
    const weighted = displayedPoints(fields.get('Weight Achieved'));
    if (displayed || points || weighted) return { name, displayed, points, weighted, releasedAt: null, source: 'student-gradebook' };
  }
  return null;
}

async function readGradeEndpoint(read) {
  try {
    return { status: 'available', value: await read() };
  } catch (error) {
    if (error.status === 403) return { status: 'forbidden' };
    if (error.status === 404) return { status: 'not_available' };
    throw error;
  }
}

export async function listBrightspaceGrades(service, { courseId, offset = 0, limit = 30 }) {
  const course = service.course(courseId);
  const version = service.database.get('sync')?.versions?.le;
  if (!/^\d+\.\d+$/.test(version ?? '')) {
    throw new CompanionError('sync-required', 'Refresh Brightspace courses before checking grades.');
  }

  const client = await service.session.client(AbortSignal.timeout(120_000), { gradeCourseId: courseId });
  const base = `/d2l/api/le/${version}/${courseId}/grades`;
  const [itemResponse, finalResponse] = await Promise.all([
    readGradeEndpoint(() => client.getJson(`${base}/values/myGradeValues/`)),
    readGradeEndpoint(() => client.getJson(`${base}/final/values/myGradeValue`)),
  ]);

  const values = itemResponse.status === 'available' ? itemResponse.value : [];
  if (!Array.isArray(values) || values.some(value => !value || typeof value !== 'object' || Array.isArray(value))) {
    throw new CompanionError('invalid-response', 'Brightspace did not return a valid student grade list.');
  }

  const gradebookPath = `/d2l/lms/grades/my_grades/main.d2l?ou=${courseId}`;
  const releaseTime = typeof finalResponse.value?.ReleasedDate === 'string' ? isoOrNull(finalResponse.value.ReleasedDate) : null;
  let finalGrade = null;
  let finalStatus = finalResponse.status;
  if (releaseTime) {
    finalGrade = { ...ownGrade(finalResponse.value), releasedAt: releaseTime, source: 'api' };
    finalStatus = 'released';
  } else if (finalResponse.status === 'available') {
    // Some gradebooks display a final result without supplying a release date in the API.
    const gradebook = await readGradeEndpoint(() => client.getText(gradebookPath));
    if (gradebook.status === 'available') {
      finalGrade = visibleFinalGrade(gradebook.value);
      finalStatus = finalGrade ? 'visible' : 'not_released';
    } else {
      finalStatus = gradebook.status;
    }
  }

  return {
    courseId,
    courseName: course.name,
    url: `${ORIGIN}${gradebookPath}`,
    checkedAt: new Date().toISOString(),
    itemsStatus: itemResponse.status,
    items: values.slice(offset, offset + limit).map(ownGrade),
    total: values.length,
    nextOffset: offset + limit < values.length ? offset + limit : null,
    finalStatus,
    finalGrade,
  };
}
