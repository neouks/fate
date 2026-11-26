export interface PlannerTodo {
  intent_id?: number;
  content: string;
  status: "pending" | "in_progress" | "completed";
  display_status?: "pending" | "in_progress" | "completed" | "finished" | "stopped" | "blocked" | "not_continued";
  linked_intent?: { id: number; state: string };
  review?: {
    state: "continue" | "deferred" | "closed";
    basis: { node_id: number; version: number }[];
    scope: string;
    reason: string;
    recovery?: string;
  };
}
