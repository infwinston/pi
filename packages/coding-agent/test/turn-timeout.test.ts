import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { type CreateAgentSessionOptions, createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { formatTurnTimeout, parseTurnTimeout } from "../src/core/turn-timeout.ts";
import { createTestResourceLoader } from "./utilities.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-turn-timeout-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("turn timeout settings", () => {
	it("uses the trusted project before user settings, including an explicit zero, and rejects invalid reloads", async () => {
		const dir = tempDir();
		mkdirSync(join(dir, ".pi"));
		const project = join(dir, ".pi", "settings.json");
		writeFileSync(join(dir, "settings.json"), '{"turnTimeoutMs":60000}');
		writeFileSync(project, '{"turnTimeoutMs":0}');
		const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
		expect(settings.getTurnTimeoutMs()).toBe(60000);
		expect(settings.getTurnTimeoutSource()).toBe("user");
		settings.setProjectTrusted(true);
		expect(settings.getTurnTimeoutSource()).toBe("project");
		expect(settings.getTurnTimeoutMs()).toBe(0);
		for (const value of [-1, 2147483648, 0.5, "off", null]) {
			writeFileSync(project, JSON.stringify({ turnTimeoutMs: value }));
			await settings.reload();
			expect(settings.getTurnTimeoutMs()).toBe(0);
			expect(settings.drainErrors()[0].error.message).toContain("turnTimeoutMs");
		}
		expect(SettingsManager.create(dir, dir).getTurnTimeoutMs()).toBe(60000);
		settings.setProjectTrusted(false);
		settings.setTurnTimeoutMs(2147483647);
		expect(() => settings.setTurnTimeoutMs(Infinity)).toThrow(/turnTimeoutMs/);
		expect(() => settings.applyOverrides({ turnTimeoutMs: -1 })).toThrow(/turnTimeoutMs/);
		await settings.flush();
		expect(SettingsManager.create(dir, dir).getTurnTimeoutMs()).toBe(2147483647);
	});

	it("accepts whole seconds and milliseconds, off and reset, not malformed or overflowing durations", () => {
		expect(parseTurnTimeout("90s")).toBe(90000);
		expect(parseTurnTimeout("1500ms")).toBe(1500);
		expect(parseTurnTimeout("off")).toBe(0);
		expect(parseTurnTimeout("reset")).toBeUndefined();
		expect(formatTurnTimeout(0)).toBe("off");
		expect(formatTurnTimeout(1500)).toBe("1500ms");
		expect(formatTurnTimeout(90000)).toBe("90s");
		for (const value of ["90", "1.5ms", "-1s", "1ms extra", "2147483648ms", "2147484s"]) {
			expect(() => parseTurnTimeout(value)).toThrow();
		}
	});
});

describe("time_remaining selection", () => {
	async function resume(
		options: Pick<CreateAgentSessionOptions, "tools" | "noTools" | "excludeTools">,
		defaultTools?: string[],
	) {
		const dir = tempDir();
		const sessionManager = SessionManager.inMemory(dir);
		sessionManager.appendMessage({
			role: "system",
			content: "",
			timestamp: Date.now(),
			toolsAdded: ["read", "time_remaining"].map((name) => ({
				name,
				description: name,
				parameters: Type.Object({}),
			})),
		});
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			sessionManager,
			model: getModel("anthropic", "claude-sonnet-4-6"),
			settingsManager: SettingsManager.inMemory({ turnTimeoutMs: 500, defaultTools }),
			resourceLoader: createTestResourceLoader(),
			...options,
		});
		cleanups.push(() => session.dispose());
		return session;
	}

	it("honors explicit tool lists, exclusions and disabled tools on resume and after toggling", async () => {
		for (const options of [
			{ tools: ["read"] },
			{ tools: [] },
			{ tools: ["-time_remaining"] },
			{ excludeTools: ["time_*"] },
			{ noTools: "all" as const },
			{ noTools: "builtin" as const },
		]) {
			const session = await resume(options);
			expect(session.getActiveToolNames()).not.toContain("time_remaining");
			session.setTurnTimeout(0);
			session.setTurnTimeout(1000);
			expect(session.getCallableToolNames()).not.toContain("time_remaining");
		}
		const onlyClock = await resume({ tools: ["time_*"] });
		expect(onlyClock.getActiveToolNames()).toEqual(["time_remaining"]);
		onlyClock.setTurnTimeout(0);
		expect(onlyClock.getActiveToolNames()).toEqual([]);
	});

	it("resolves default tool modifiers against the timed defaults", async () => {
		for (const list of [[], ["read"], ["-time_remaining"]]) {
			expect((await resume({}, list)).getActiveToolNames()).not.toContain("time_remaining");
		}
		expect((await resume({}, ["-bash"])).getActiveToolNames()).toContain("time_remaining");
		expect((await resume({ tools: ["+time_remaining"] }, ["read"])).getActiveToolNames()).toContain("time_remaining");
	});
});
