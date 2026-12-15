/**
 * How bad a finding of the game's tests is, by one table of rules: what `test-report` sorts by, and
 * what its file prints, so a P1 means the same in every game. A scenario may name its own priority;
 * everything else follows from what was found.
 */

/** The four priorities. Never rename a value: scenario files and reports hold them. */
export const Priority = { P0: "P0", P1: "P1", P2: "P2", P3: "P3" } as const;
export type Priority = (typeof Priority)[keyof typeof Priority];

/** What a test can find. */
export const Finding = {
  NotStartable: "not-startable",
  Closed: "closed",
  Hung: "hung",
  BrokenFile: "broken-file",
  ScenarioFailed: "scenario-failed",
  TestFailed: "test-failed",
  ErrorPrinted: "error-printed",
  PictureChanged: "picture-changed",
  InterfaceOff: "interface-off",
  BrokenScenario: "broken-scenario",
  Warning: "warning",
} as const;
export type Finding = (typeof Finding)[keyof typeof Finding];

/** Each finding's priority, and the rule as the report prints it. */
export const RULES: Record<Finding, { priority: Priority; rule: string }> = {
  [Finding.NotStartable]: { priority: Priority.P0, rule: "the game or a scene a scenario starts does not start" },
  [Finding.Closed]: { priority: Priority.P0, rule: "the game crashed or closed itself while it was played" },
  [Finding.Hung]: { priority: Priority.P0, rule: "the game stopped answering" },
  [Finding.BrokenFile]: { priority: Priority.P1, rule: "Godot names an error in a script, scene or resource" },
  [Finding.ScenarioFailed]: {
    priority: Priority.P1,
    rule: "a scenario's step or check failed (the scenario's own priority when it names one)",
  },
  [Finding.TestFailed]: { priority: Priority.P1, rule: "one of the game's own tests failed" },
  [Finding.ErrorPrinted]: {
    priority: Priority.P2,
    rule: "the game printed an error, and the scenario's checks passed",
  },
  [Finding.PictureChanged]: { priority: Priority.P2, rule: "a picture differs from its baseline past its tolerance" },
  [Finding.InterfaceOff]: {
    priority: Priority.P2,
    rule: "text or a button is past the screen's edge or under another",
  },
  [Finding.BrokenScenario]: { priority: Priority.P3, rule: "a scenario or a picture's entry can't be read or taken" },
  [Finding.Warning]: { priority: Priority.P3, rule: "Godot gives a warning" },
};
