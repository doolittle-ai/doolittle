import { parentPort, workerData } from "node:worker_threads";
import { seedPackagedDesktopPglite } from "@doolittle/agent/runtime/bootstrap/runtime/desktop-database-seed";

if (!parentPort)
  throw new Error("Desktop database preparation requires its managed worker.");
const { dataDir, databaseDir } = workerData as {
  dataDir: string;
  databaseDir: string;
};
parentPort.postMessage(await seedPackagedDesktopPglite(dataDir, databaseDir));
