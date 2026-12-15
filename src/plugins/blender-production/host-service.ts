/** The host services this plugin calls, by their public SDK names. */
export const HostService = {
  AssetsDeliver: "assets.deliver",
  JobsRead: "jobs.read",
  JobsWrite: "jobs.write",
  NativeJobs: "native.jobs",
  NativeResult: "native.result",
  NativeRun: "native.run",
  RuntimeDetect: "runtime.detect",
  StorageRoot: "storage.root",
} as const;
