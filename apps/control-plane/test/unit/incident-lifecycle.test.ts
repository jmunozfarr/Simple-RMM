import { describe, expect, it } from "vitest";

import { canTransition, type IncidentState } from "../../src/incidents/lifecycle.js";

const states: readonly IncidentState[] = ["open", "acknowledged", "resolved"];

describe("incident lifecycle", () => {
  it("allows only the approved directed state transitions", () => {
    const actual = states.flatMap((from) =>
      states.map((to) => ({ allowed: canTransition(from, to), from, to })),
    );

    expect(actual).toEqual([
      { allowed: false, from: "open", to: "open" },
      { allowed: true, from: "open", to: "acknowledged" },
      { allowed: true, from: "open", to: "resolved" },
      { allowed: false, from: "acknowledged", to: "open" },
      { allowed: false, from: "acknowledged", to: "acknowledged" },
      { allowed: true, from: "acknowledged", to: "resolved" },
      { allowed: false, from: "resolved", to: "open" },
      { allowed: false, from: "resolved", to: "acknowledged" },
      { allowed: false, from: "resolved", to: "resolved" },
    ]);
  });
});
