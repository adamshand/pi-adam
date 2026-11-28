import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerEnvFeature } from "./env.ts";
import { createTestExtensionApi, createTestExtensionContext } from "./test-extension.ts";

function setupEnvHarness(initial: NodeJS.ProcessEnv, globalEnvPath: string) {
	const env: NodeJS.ProcessEnv = { ...initial };
	type Handler = (event: Record<never, never>, ctx: ExtensionContext) => void;
	type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, Command>();
	registerEnvFeature(createTestExtensionApi({
		on(name: string, handler: Handler) { handlers.set(name, handler); },
		registerCommand(name: string, command: Command) { commands.set(name, command); },
	}), { globalEnvPath, environment: env });
	return { env, handlers, commands };
}

test("loads global and trusted project env files, respects shell precedence, expands variables, and restores on shutdown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adam-env-"));
	try {
		const globalEnvPath = join(dir, "global.env");
		const projectDir = join(dir, "project");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(globalEnvPath, [
			"# Comment line",
			"export SHARED=from-global",
			"SHELL_WINS=ignored",
			'QUOTED="line1\\n$SHELL_WINS"',
			"LITERAL='$SHARED'",
			"ESCAPED=price\\$5",
			"COMMENTED=hello   # trailing comment",
			"CYCLE_A=$CYCLE_B",
			"CYCLE_B=$CYCLE_A",
		].join("\n"));
		writeFileSync(join(projectDir, ".pi", "env"), [
			"SHARED=from-project",
			"DERIVED=${SHARED}/sub",
		].join("\n"));

		const { env, handlers, commands } = setupEnvHarness({ SHELL_WINS: "from-shell" }, globalEnvPath);
		const notices: string[] = [];
		const ctx = createTestExtensionContext({
			cwd: projectDir,
			isProjectTrusted: () => true,
			ui: { notify(text: string) { notices.push(text); } },
		});

		handlers.get("session_start")?.({}, ctx);
		assert.equal(env.SHELL_WINS, "from-shell");
		assert.equal(env.SHARED, "from-project");
		assert.equal(env.DERIVED, "from-project/sub");
		assert.equal(env.QUOTED, "line1\nfrom-shell");
		assert.equal(env.LITERAL, "$SHARED");
		assert.equal(env.ESCAPED, "price$5");
		assert.equal(env.COMMENTED, "hello");
		assert.equal(env.CYCLE_A, "");

		// Mutate one variable externally; shutdown must preserve external changes.
		env.COMMENTED = "changed-elsewhere";

		await commands.get("env")?.handler("", ctx);
		const output = notices.at(-1) ?? "";
		assert.match(output, /SHARED=••••••\s+\[\.pi\/env\]/);
		assert.match(output, /SHELL_WINS=••••••\s+\[~\/\.pi\/env; shell override\]/);
		assert.doesNotMatch(output, /from-project|from-shell/);

		handlers.get("session_shutdown")?.({}, ctx);
		assert.equal(env.SHELL_WINS, "from-shell");
		assert.equal(env.SHARED, undefined);
		assert.equal(env.DERIVED, undefined);
		assert.equal(env.COMMENTED, "changed-elsewhere");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skips untrusted project .pi/env files", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adam-env-untrusted-"));
	try {
		const globalEnvPath = join(dir, "global.env");
		const projectDir = join(dir, "project");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(globalEnvPath, "GLOBAL_ONLY=yes\n");
		writeFileSync(join(projectDir, ".pi", "env"), "PROJECT_SECRET=nope\n");

		const { env, handlers } = setupEnvHarness({}, globalEnvPath);
		const ctx = createTestExtensionContext({
			cwd: projectDir,
			isProjectTrusted: () => false,
		});

		handlers.get("session_start")?.({}, ctx);
		assert.equal(env.GLOBAL_ONLY, "yes");
		assert.equal(env.PROJECT_SECRET, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
