export const BUILTIN_AGENT_NAMES = {
  reporter: "Reporter",
  goals: "Goals",
  planner: "Planner",
  mainagent: "Main Agent",
  worker: "Worker",
  auto: "Auto",
  pentest: "Pentest",
  pi: "Pi Agent",
} as const;

export function builtinAgentName(key: string): string | undefined {
  return Object.hasOwn(BUILTIN_AGENT_NAMES, key)
    ? BUILTIN_AGENT_NAMES[key as keyof typeof BUILTIN_AGENT_NAMES]
    : undefined;
}
