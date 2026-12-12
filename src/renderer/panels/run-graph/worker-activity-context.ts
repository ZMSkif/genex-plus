/**
 * What the shown build's workers are doing (`worker-activity.ts`), read once by the stage from
 * its chat's whole log and handed to the Builds list and a worker's card.
 */
import { createContext, useContext } from "react";
import type { WorkerActivity } from "../../worker-activity.ts";

const NONE: ReadonlyMap<string, WorkerActivity> = new Map();

/** The workers' latest calls by worker key; empty while the Builds tab is not shown. */
export const WorkerActivityContext = createContext<ReadonlyMap<string, WorkerActivity>>(NONE);

/** The workers' latest calls, as the stage read them. */
export const useWorkerActivity = (): ReadonlyMap<string, WorkerActivity> => useContext(WorkerActivityContext);
