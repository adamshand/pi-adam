import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { registerAnnotateFeature } from "./features/annotate.ts";
import { registerCodexImageFeature } from "./features/codex-image.ts";
import { registerStagedCommandsFeature } from "./features/staged-commands.ts";
import { registerCompactionFeature } from "./features/compaction.ts";
import { registerEnvFeature } from "./features/env.ts";
import { registerFooterFeature } from "./features/footer.ts";
import { registerHerdrAppTodosFeature } from "./features/herdr-app-todos.ts";
import { registerHerdrRecoveryFeature } from "./features/herdr-recovery.ts";
import { registerHerdrSessionNameFeature } from "./features/herdr-session-name.ts";
import { registerMruFeature } from "./features/mru.ts";
import { registerSessionSearchFeature } from "./features/session-search.ts";
import { registerProjectNoteFeature } from "./features/project-note.ts";
import { registerSaveImageFeature } from "./features/save-image.ts";
import { registerTodosFeature } from "./features/todos.ts";
import { registerTimersFeature } from "./features/timers.ts";
import { registerToolCollapseFeature } from "./features/tool-collapse.ts";
import { registerTurnStampFeature } from "./features/turn-stamp.ts";
import { registerTimeTrackingFeature } from "./features/time-tracking.ts";

const SKILLS_DIR = resolve(import.meta.dirname, "skills");

export default function piAdam(pi: ExtensionAPI): void {
	pi.on("resources_discover", () => ({ skillPaths: [SKILLS_DIR] }));
	registerAnnotateFeature(pi);
	registerCodexImageFeature(pi);
	registerSaveImageFeature(pi);
	registerSessionSearchFeature(pi);
	registerProjectNoteFeature(pi);
	registerCompactionFeature(pi);
	registerStagedCommandsFeature(pi);
	registerEnvFeature(pi);
	const tracking = registerTimeTrackingFeature(pi);
	registerFooterFeature(pi, process.env, tracking);
	registerHerdrSessionNameFeature(pi);
	registerHerdrRecoveryFeature(pi);
	registerTodosFeature(pi);
	registerHerdrAppTodosFeature(pi);
	registerMruFeature(pi);
	registerTurnStampFeature(pi, Date.now, tracking);
	registerTimersFeature(pi);
	registerToolCollapseFeature(pi);
}
