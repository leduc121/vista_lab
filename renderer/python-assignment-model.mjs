export function isPythonAssignment(assignment) {
  return assignment?.constraints?.language === 'python';
}

export function restorePythonSource(programWorkspace, localWorkspace, starter) {
  if (typeof programWorkspace?.source === 'string') return programWorkspace.source;
  if (typeof localWorkspace?.source === 'string') return localWorkspace.source;
  return starter;
}

/**
 * Which run the workspace shows when it opens. Besides the run linked to this attempt's draft, an editable attempt never shows a run that an
 * earlier attempt submitted, or one made before it started (an earlier attempt's failed run).
 */
export function jobToRestore(jobs, { jobId = null, classroomAssignmentId, editable, attemptStartedAt = null }) {
  const linked = jobId ? jobs.find((job) => job.id === jobId) : null;
  const since = Date.parse(attemptStartedAt);
  const earlier = (job) => Boolean(job.submission?.submissionId) || Date.parse(job.createdAt) < since;
  return linked || jobs.find((job) => job.assignmentContext?.classroomAssignmentId === classroomAssignmentId && !(editable && earlier(job))) || null;
}

export function canSubmitPythonJob(job, locked = false) {
  return !locked && job?.state === 'COMPLETED' && !job?.submission?.submissionId;
}

/** The class context of an opened assignment comes from `/me/python-assignments`: `/me/learning` rows carry no organization id. */
export function withClassContext(lab, rows, classroomAssignmentId) {
  const row = Array.isArray(rows) ? rows.find((item) => item?.classroomAssignmentId === classroomAssignmentId) : null;
  return row ? { ...lab, organizationId: row.organizationId, classroomId: row.classroomId, classroomAssignmentId } : { ...lab, classroomAssignmentId };
}

export function pythonJobRequest(lab, assignment, source, idempotencyKey, lessonTitle) {
  const organizationId = lab?.organizationId || lab?.organization_id;
  const classroomId = lab?.classroomId || lab?.classroom_id;
  const classroomAssignmentId = lab?.classroomAssignmentId || lab?.classroom_assignment_id || lab?.id;
  if (!organizationId || !classroomId || !classroomAssignmentId || typeof source !== 'string' || !source.trim()) throw new Error('The assigned Python workspace is missing its authorized class context.');
  return {
    organizationId, classroomId, classroomAssignmentId,
    lessonRef: `${lab.courseTitle || lab.course_title || ''} / ${lessonTitle || ''}`.slice(0, 120),
    source, idempotencyKey, mode: 'simulation'
  };
}

/** Read-only lines about Instructor-approved robot runs of this assignment's submissions. A fake follower is never worded as a real robot. */
export function robotRunLines(executions, jobs, classroomAssignmentId) {
  const mine = new Set((Array.isArray(jobs) ? jobs : [])
    .filter((job) => job.assignmentContext?.classroomAssignmentId === classroomAssignmentId && job.submission?.submissionId)
    .map((job) => job.submission.submissionId));
  return (Array.isArray(executions) ? executions : []).filter((run) => mine.has(run.submissionId)).map((run) => [
    new Date(run.createdAt).toLocaleString('vi-VN'),
    String(run.id).slice(0, 8),
    run.state,
    run.engine === 'fake-follower' ? 'fake follower (no real robot moved)' : run.engine === 'so101-follower' ? 'REAL robot' : run.physical ? 'approved for the REAL robot' : 'approved for the fake follower',
    Number.isInteger(run.stepsDone) ? `${run.stepsDone} steps` : '',
    run.resultCode || ''
  ].filter(Boolean).join(' · '));
}
