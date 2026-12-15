/**
 * The thread one model is worked on in. It takes one request, answers it and ends; a model that takes
 * too long or too much memory takes this thread down and nothing else.
 */
import { parentPort, workerData } from "node:worker_threads";
import { errorMessage } from "../../shared/errors.ts";
import { ModelRefused, Refusal } from "./gltf-file.ts";
import { analyzeModel, optimizeModel } from "./model-task.ts";
import { type AnalyzeRequest, type OptimizeRequest, Work } from "./work.ts";

const request = workerData as AnalyzeRequest | OptimizeRequest;

try {
  const value = request.work === Work.Analyze ? await analyzeModel(request) : await optimizeModel(request);
  parentPort?.postMessage({ value });
} catch (error) {
  const code = error instanceof ModelRefused ? error.code : Refusal.Broken;
  parentPort?.postMessage({ refused: { code, why: errorMessage(error) } });
}
