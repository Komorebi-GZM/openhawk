import { runScript } from "../../scripts/script-main.ts";
import { standalone } from "./standalone.ts";

const [command = "", ...options] = process.argv.slice(2);

runScript(standalone(command, options));
