// Runs the sample reviews through the reply prompt (src/samples/run.ts). Vite, which Vitest already installs, loads the
// TypeScript. Usage: npm run drafts:sample -- <vertical> <language>
import { runnerImport } from "vite";

const { module } = await runnerImport("/src/samples/run.ts", { configFile: false, envFile: false, logLevel: "error" });
process.exitCode = await module.main(process.argv.slice(2));
