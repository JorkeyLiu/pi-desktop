export const TODO_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];
export type SessionTodo = {
  content: string;
  status: TodoStatus;
};

export type SessionTodoSnapshot = {
  sessionId: string;
  todos: SessionTodo[];
  revision: number;
  updatedAt: number;
};
