import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultMruStatePath, getSubmittedSlashCommand, parseMruState, registerMruFeature } from "./mru.ts";
import { createTestExtensionApi } from "./test-extension.ts";

test("recognizes slash commands submitted with Enter", () => {
	assert.equal(getSubmittedSlashCommand("\r", "/reload"), "reload");
	assert.equal(getSubmittedSlashCommand("\n", "  /model gpt-5  "), "model");
	assert.equal(getSubmittedSlashCommand("x", "/reload"), undefined);
	assert.equal(getSubmittedSlashCommand("\r", "ordinary prompt"), undefined);
	assert.equal(getSubmittedSlashCommand("\r", "/"), undefined);
});

test("rejects malformed persisted command usage and filters non-command entries", () => {
	assert.deepEqual(parseMruState('{"version":1,"commands":{"reload":{"lastUsed":10,"count":2},"hello world":{"lastUsed":12,"count":1}}}'), {
		version: 1,
		commands: { reload: { lastUsed: 10, count: 2 } },
	});
	assert.equal(parseMruState('{"version":1,"commands":[]}'), undefined);
	assert.equal(parseMruState('{"version":1,"commands":{"reload":null}}'), undefined);
});

test("uses XDG_STATE_HOME for MRU state persistence", () => {
	assert.equal(defaultMruStatePath({ XDG_STATE_HOME: "/tmp/xdg-state" }), "/tmp/xdg-state/pi-adam/mru-state.json");
});

test("input hook records slash commands and ignores ordinary chat messages", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adam-mru-"));
	try {
		const statePath = join(dir, "mru-state.json");
		const legacyPath = join(dir, "legacy.json");
		writeFileSync(legacyPath, JSON.stringify({
			version: 1,
			commands: {
				model: { lastUsed: 10, count: 1 },
				"hello there": { lastUsed: 20, count: 1 },
			},
		}));
		type InputHandler = (event: { text: string; source: string }) => { action: string };
		let inputHandler: InputHandler | undefined;
		const pi = createTestExtensionApi({
			on(event: string, handler: InputHandler) {
				if (event === "input") inputHandler = handler;
			},
			registerCommand() {},
		});

		registerMruFeature(pi, { statePath, legacyStatePath: legacyPath });
		inputHandler?.({ text: "hello? this is normal chat", source: "interactive" });
		inputHandler?.({ text: "  /reload now  ", source: "interactive" });
		inputHandler?.({ text: "/ignored", source: "extension" });

		const saved = parseMruState(readFileSync(statePath, "utf8"));
		assert.deepEqual(Object.keys(saved?.commands ?? {}).sort(), ["model", "reload"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tracks command submissions without replacing the core editor", () => {
	type SessionContext = {
		mode: "tui";
		ui: {
			addAutocompleteProvider(): void;
			onTerminalInput(): () => void;
			getEditorText(): string;
			setEditorComponent(): void;
		};
	};
	type HarnessEvent = Record<never, never>;
	type HandlerResult = Record<string, string> | undefined;
	type Handler = (event: HarnessEvent, ctx: SessionContext) => HandlerResult;
	const handlers = new Map<string, Handler>();
	let terminalListenerInstalled = false;
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerCommand() {},
	};

	const dir = mkdtempSync(join(tmpdir(), "pi-adam-mru-editor-"));
	try {
		registerMruFeature(createTestExtensionApi(pi), { statePath: join(dir, "mru-state.json") });
		handlers.get("session_start")?.({}, {
			mode: "tui",
			ui: {
				addAutocompleteProvider() {},
				onTerminalInput() {
					terminalListenerInstalled = true;
					return () => {};
				},
				getEditorText() {
					return "";
				},
				setEditorComponent() {
					assert.fail("MRU tracking must not replace the editor or its kill ring");
				},
			},
		});

		assert.equal(terminalListenerInstalled, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
