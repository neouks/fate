// Labels for views that only have a role key. Agent records use the API name.
export const agentNames = {
  reporter: "Reporter",
  goals: "Goals",
  planner: "Planner",
  mainagent: "Main Agent",
  worker: "Worker",
  auto: "Auto",
  pentest: "Pentest",
  pi: "Pi Agent",
} as const;

export function agentNameForRole(role: string): string | undefined {
  if (role === "main") return agentNames.mainagent;
  if (role === "retester") return "Retester";
  return Object.prototype.hasOwnProperty.call(agentNames, role)
    ? agentNames[role as keyof typeof agentNames]
    : undefined;
}
