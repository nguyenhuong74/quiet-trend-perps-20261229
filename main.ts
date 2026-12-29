// Sandbox entrypoint: hand the bind receipt to the grader untouched.
// The live bot (node/bot.mjs) runs on the entrant's machine, never in the sandbox,
// and no secret is read here: PREDICTED.json is a public signed receipt.
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const targetDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
mkdirSync(targetDir, { recursive: true });
copyFileSync(join(sourceDir, "PREDICTED.json"), join(targetDir, "PREDICTED.json"));
console.log("PREDICTED.json delivered to the output folder.");
