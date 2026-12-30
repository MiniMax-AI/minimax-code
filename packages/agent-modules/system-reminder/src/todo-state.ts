export type TodoStatus = string;

export interface TodoStateSummary {
  total: number;
  active: number;
  completed: number;
  cancelled: number;
}

/** Counts of a todo list by status; the host's cadence reminder decides what to do with them. */
export function summarizeTodoStatuses(todos: Array<{ status: TodoStatus }>): TodoStateSummary {
  let completed = 0;
  let cancelled = 0;
  let active = 0;

  for (const todo of todos) {
    if (todo.status === 'completed') completed += 1;
    else if (todo.status === 'cancelled') cancelled += 1;
    else active += 1;
  }

  return { total: todos.length, active, completed, cancelled };
}
