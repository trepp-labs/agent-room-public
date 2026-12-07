// Person-facing handoff. The machine status stays on the task.
// These four words are the only ones this view uses, and each one matches a real phase.
// Grade and effort travel with the phase. Model names do not.

function assertNever(value) {
  throw new Error(`unexpected handoff status: ${value}`);
}

function phase(status) {
  switch (status) {
    case 'waiting':
    case 'ready':
      return { status: 'queued', label: 'Queued' };
    case 'claimed':
      return { status: 'running', label: 'Running' };
    case 'review':
      return { status: 'review', label: 'Review' };
    case 'done':
      return { status: 'done', label: 'Done' };
    case 'blocked':
    case 'stopped':
    case 'failed':
    case 'canceled':
      return null;
    default: {
      const unexpected = status;
      assertNever(unexpected);
    }
  }
}

export function handoffOf(task) {
  const shown = phase(task?.status);
  if (!shown) return null;
  return {
    status: shown.status,
    label: shown.label,
    grade: task.grade,
    effort: task.effort,
  };
}
