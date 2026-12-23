import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { TURN_TIMEOUT_ENTRY } from "../../src/core/turn-timeout.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	vi.useRealTimers();
});

async function setup(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness(options);
	cleanups.push(harness.cleanup);
	return harness;
}

describe("turn deadline", () => {
	it("adds no timer or clock tool by default", async () => {
		const h = await setup();
		expect(h.session.getTurnTimeout()).toEqual({ timeoutMs: 0, source: "default" });
		expect(h.session.getAllTools().some((tool) => tool.name === "time_remaining")).toBe(false);
		vi.useFakeTimers();
		h.setResponses([
			() => {
				expect(vi.getTimerCount()).toBe(0);
				vi.advanceTimersByTime(100000);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("go");
		expect(h.session.getLastAssistantText()).toBe("done");
	});

	it("shares elapsed time across the reply and tools and starts the next reply with a fresh limit", async () => {
		const h = await setup({ settings: { turnTimeoutMs: 90000 } });
		h.session.agent.toolExecution = "sequential";
		vi.useFakeTimers();
		let clockCalls = 0;
		h.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && ++clockCalls === 2) vi.advanceTimersByTime(30000);
			if (event.type === "turn_end") vi.advanceTimersByTime(100000);
		});
		h.setResponses([
			() => {
				vi.advanceTimersByTime(25000);
				return fauxAssistantMessage([fauxToolCall("time_remaining", {}), fauxToolCall("time_remaining", {})], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage(fauxToolCall("time_remaining", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("go");
		expect(h.session.messages.filter((m) => m.role === "toolResult").map(getMessageText)).toEqual([
			"65 of 90 seconds left when checked in turn 1.",
			"35 of 90 seconds left when checked in turn 1.",
			"90 of 90 seconds left when checked in turn 2.",
		]);
		expect(h.eventsOfType("turn_timeout")).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("expires while streaming with tools disabled, skips retries and accepts another prompt", async () => {
		const h = await setup({ settings: { turnTimeoutMs: 50 }, initialActiveToolNames: [], allowedToolNames: [] });
		expect(h.session.getActiveToolNames()).toEqual([]);
		vi.useFakeTimers();
		let expired = false;
		h.session.subscribe((event) => {
			if (event.type === "message_update" && !expired) {
				expired = true;
				vi.advanceTimersByTime(50);
			}
		});
		h.setResponses([fauxAssistantMessage("partial reply"), fauxAssistantMessage("recovered")]);
		await h.session.prompt("go");
		expect(h.eventsOfType("turn_timeout")).toEqual([{ type: "turn_timeout", timeoutMs: 50, turnIndex: 0 }]);
		expect(h.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
		expect(h.eventsOfType("agent_end")[0].willRetry).toBe(false);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(h.getPendingResponseCount()).toBe(1);
		await h.session.prompt("again");
		expect(h.session.getLastAssistantText()).toBe("recovered");
		expect(h.eventsOfType("agent_settled")[1].aborted).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not retry a transient error reported after expiry", async () => {
		const h = await setup({ settings: { turnTimeoutMs: 50 } });
		vi.useFakeTimers();
		h.setResponses([
			() => {
				vi.advanceTimersByTime(50);
				throw new Error("overloaded_error");
			},
			fauxAssistantMessage("not reached"),
		]);
		await h.session.prompt("go");
		expect(h.eventsOfType("turn_timeout")).toHaveLength(1);
		expect(h.eventsOfType("agent_end")[0].willRetry).toBe(false);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(h.getPendingResponseCount()).toBe(1);
	});

	it("aborts a late tool, records the whole batch and starts no further tool or request", async () => {
		const signals: boolean[] = [];
		const h = await setup({
			settings: { turnTimeoutMs: 100 },
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "slow",
						label: "Slow",
						description: "Ignores cancellation",
						parameters: Type.Object({}),
						async execute(_id, _params, signal) {
							vi.advanceTimersByTime(100);
							signals.push(signal?.aborted ?? false);
							vi.advanceTimersByTime(100);
							return { content: [{ type: "text", text: "late" }], details: {} };
						},
					});
				},
			],
		});
		h.session.agent.toolExecution = "sequential";
		vi.useFakeTimers();
		h.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", {}), fauxToolCall("slow", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("not reached"),
		]);
		await h.session.prompt("go");
		expect(signals).toEqual([true]);
		expect(h.eventsOfType("turn_timeout")).toHaveLength(1);
		expect(h.eventsOfType("turn_end")[0].toolResults.map(getMessageText)).toEqual(["late", "Operation aborted"]);
		expect(h.sessionManager.buildSessionContext().messages.filter((m) => m.role === "toolResult")).toHaveLength(2);
		expect(h.getPendingResponseCount()).toBe(1);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps a mid-turn change for the next reply, even across the previous deadline", async () => {
		const h = await setup({ settings: { turnTimeoutMs: 100 } });
		vi.useFakeTimers();
		const tools: string[][] = [];
		h.setResponses([
			(context) => {
				tools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				h.session.setTurnTimeout(0);
				vi.advanceTimersByTime(50);
				return fauxAssistantMessage(fauxToolCall("time_remaining", {}), { stopReason: "toolUse" });
			},
			(context) => {
				tools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				vi.advanceTimersByTime(500);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("go");
		expect(tools[0]).toContain("time_remaining");
		expect(tools[1]).not.toContain("time_remaining");
		expect(h.eventsOfType("turn_end")[0].toolResults[0].details).toMatchObject({
			remainingSeconds: 0.05,
			limitSeconds: 0.1,
		});
		expect(h.eventsOfType("turn_timeout")).toEqual([]);
	});

	it.each(["abort", "dispose"] as const)("clears the deadline on %s", async (action) => {
		const h = await setup({ settings: { turnTimeoutMs: 100 } });
		vi.useFakeTimers();
		let timerCount: number | undefined;
		h.setResponses([
			() => {
				void h.session[action]();
				timerCount = vi.getTimerCount();
				vi.advanceTimersByTime(1000);
				return fauxAssistantMessage("cancelled");
			},
		]);
		await h.session.prompt("go");
		expect(timerCount).toBe(0);
		expect(h.eventsOfType("turn_timeout")).toEqual([]);
	});
});

describe("session timeout overrides", () => {
	it("restores the last valid setting across branches and resumes but not forks or fresh sessions", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-timeout-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const original = await setup({ sessionManager: SessionManager.create(dir, dir) });
		original.session.setTurnTimeout(90000);
		original.setResponses([fauxAssistantMessage("ok")]);
		await original.session.prompt("go");
		const path = original.session.sessionFile!;
		const fork = await setup({ sessionManager: SessionManager.forkFrom(path, dir, dir) });
		expect(fork.session.getTurnTimeout().timeoutMs).toBe(0);
		expect(fork.session.getActiveToolNames()).not.toContain("time_remaining");
		const resume = async () =>
			(await setup({ sessionManager: SessionManager.open(path), settings: { turnTimeoutMs: 60000 } })).session;
		const resumed = await resume();
		expect(resumed.getTurnTimeout()).toEqual({ timeoutMs: 90000, source: "session" });
		expect(resumed.getActiveToolNames()).toContain("time_remaining");
		resumed.setTurnTimeout(0);
		resumed.sessionManager.resetLeaf();
		resumed.sessionManager.appendCustomEntry(TURN_TIMEOUT_ENTRY, { sessionId: resumed.sessionId, timeoutMs: -1 });
		const off = await resume();
		expect(off.getTurnTimeout()).toEqual({ timeoutMs: 0, source: "session" });
		expect(off.getActiveToolNames()).not.toContain("time_remaining");
		off.setTurnTimeout(undefined);
		const reset = await resume();
		expect(reset.getTurnTimeout()).toEqual({ timeoutMs: 60000, source: "user" });
		expect(reset.getActiveToolNames()).toContain("time_remaining");
		expect(reset.messages).toEqual([]);
		expect((await setup()).session.getTurnTimeout().timeoutMs).toBe(0);
	});

	it("does not change or persist a valid override on invalid input", async () => {
		const { session, sessionManager } = await setup();
		session.setTurnTimeout(1500);
		const count = sessionManager.getEntryCount();
		for (const value of [-1, 0.5, Number.NaN, Infinity, 2147483648]) {
			expect(() => session.setTurnTimeout(value)).toThrow(/turnTimeoutMs/);
		}
		expect(sessionManager.getEntryCount()).toBe(count);
		expect(session.getTurnTimeout()).toEqual({ timeoutMs: 1500, source: "session" });
	});
});
