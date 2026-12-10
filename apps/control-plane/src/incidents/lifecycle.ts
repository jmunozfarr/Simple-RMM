export const incidentStates = ["open", "acknowledged", "resolved"] as const;

export type IncidentState = (typeof incidentStates)[number];

export function canTransition(from: IncidentState, to: IncidentState): boolean {
  return (
    (from === "open" && (to === "acknowledged" || to === "resolved")) ||
    (from === "acknowledged" && to === "resolved")
  );
}
