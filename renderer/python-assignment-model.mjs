export function isPythonAssignment(assignment) {
  return assignment?.constraints?.language === 'python';
}

export function restorePythonSource(programWorkspace, localWorkspace, starter) {
  if (typeof programWorkspace?.source === 'string') return programWorkspace.source;
  if (typeof localWorkspace?.source === 'string') return localWorkspace.source;
  return starter;
}

/** Which run the workspace shows when it opens. An editable attempt never shows a run that an earlier attempt already submitted. */
export function jobToRestore(jobs, { jobId = null, classroomAssignmentId, editable }) {
  const linked = jobId ? jobs.find((job) => job.id === jobId) : null;
  return linked || jobs.find((job) => job.assignmentContext?.classroomAssignmentId === classroomAssignmentId && !(editable && job.submission?.submissionId)) || null;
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
