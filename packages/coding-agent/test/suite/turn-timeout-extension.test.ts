import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import turnTimeout from "../../examples/extensions/turn-timeout.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, createTestUiContext, getMessageText, type HarnessOptions } from "./harness.ts";

const cleanups: Array<() => void> = [];
const errors: string[] = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	vi.useRealTimers();
	expect(errors.splice(0)).toEqual([]);
});

async function setup(turnTimeoutMs?: unknown, options: HarnessOptions = {}) {
	// As in settings.json, the extension's key isn't part of Pi's Settings type.
	const settings = { ...options.settings, turnTimeoutMs };
	const h = await createHarness({
		...options,
		settings,
		extensionFactories: [turnTimeout, ...(options.extensionFactories ?? [])],
	});
	cleanups.push(h.cleanup);
	const notices: string[] = [];
	await h.session.bindExtensions({
		mode: "tui",
		uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
		onError: ({ error }) => errors.push(error),
	});
	return { ...h, notices };
}

describe("turn-timeout extension", () => {
	it("adds no clock, guidance or timer without a limit", async () => {
		const h = await setup();
		await h.session.prompt("/turn-timeout");
		expect(h.notices).toEqual(["Request timeout: off (default)"]);
		expect(h.session.getAllTools().some((tool) => tool.name === "time_remaining")).toBe(false);
		vi.useFakeTimers();
		let prompt = "";
		let count: number | undefined;
		h.setResponses([
			(context) => {
				prompt = getCurrentSystemPrompt(context.messages);
				count = vi.getTimerCount();
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("go");
		expect(count).toBe(0);
		expect(prompt).not.toContain("turn_timeout");
		expect(prompt).not.toContain("time_remaining");
	});

	it("shares one countdown across model replies, tools and the pauses between them", async () => {
		const h = await setup(90000);
		h.session.agent.toolExecution = "sequential";
		vi.useFakeTimers();
		let clockCalls = 0;
		h.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && ++clockCalls === 2) vi.advanceTimersByTime(30000);
			if (event.type === "turn_end") vi.advanceTimersByTime(5000);
		});
		const prompts: string[] = [];
		h.setResponses([
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				vi.advanceTimersByTime(25000);
				return fauxAssistantMessage([fauxToolCall("time_remaining", {}), fauxToolCall("time_remaining", {})], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				return fauxAssistantMessage(fauxToolCall("time_remaining", {}), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("go");
		for (const prompt of prompts) {
			expect(prompt).toContain("This entire user request has a 90s time limit.");
			expect(prompt).toContain("All replies, tool calls and retries share one countdown.");
			expect(prompt).toContain("If you exceed this time limit, Pi will terminate the request.");
			expect(prompt).toContain("Pi asks running tools to stop, but they may finish late.");
			expect(prompt).toContain("Plan your work within the remaining time.");
			expect(prompt).toContain("Use time_remaining before long operations or when unsure what fits.");
			expect(prompt).not.toContain("fresh limit");
		}
		expect(h.session.messages.filter((m) => m.role === "toolResult").map(getMessageText)).toEqual([
			"65 of 90 seconds left for this request when checked.",
			"35 of 90 seconds left for this request when checked.",
			"30 of 90 seconds left for this request when checked.",
		]);
		expect(h.notices).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("stops an 810ms tool loop at 500ms, then gives the next request a fresh budget", async () => {
		const starts: number[] = [];
		const aborts: number[] = [];
		const h = await setup(500, {
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "step",
						label: "Step",
						description: "A short step",
						parameters: Type.Object({}),
						async execute(_id, _params, signal) {
							starts.push(performance.now());
							const onAbort = () => aborts.push(performance.now());
							signal?.addEventListener("abort", onAbort);
							vi.advanceTimersByTime(230);
							signal?.removeEventListener("abort", onAbort);
							return { content: [{ type: "text", text: "step" }], details: {} };
						},
					});
				},
			],
		});
		vi.useFakeTimers();
		const step = () => {
			vi.advanceTimersByTime(30);
			return fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" });
		};
		h.setResponses([
			step,
			step,
			step,
			() => {
				vi.advanceTimersByTime(30);
				return fauxAssistantMessage("all done");
			},
		]);
		await h.session.prompt("go");
		expect(starts).toEqual([30, 290]);
		expect(aborts).toEqual([500]);
		expect(h.notices).toEqual(["Request timed out after 500ms."]);
		expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
		vi.advanceTimersByTime(10000);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("time_remaining", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("new request");
		expect(h.eventsOfType("tool_execution_end").at(-1)?.result.details).toEqual({
			remainingSeconds: 0.5,
			limitSeconds: 0.5,
		});
		expect(h.eventsOfType("agent_settled")[1].aborted).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("counts time spent in delayed preparation and turn_start hooks before the first model reply", async () => {
		const h = await setup(500, {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						vi.advanceTimersByTime(200);
					});
					pi.on("turn_start", () => {
						vi.advanceTimersByTime(200);
					});
				},
			],
		});
		vi.useFakeTimers();
		h.setResponses([
			() => {
				vi.advanceTimersByTime(101);
				return fauxAssistantMessage("too late");
			},
		]);
		await h.session.prompt("go");
		expect(h.notices).toEqual(["Request timed out after 500ms."]);
		expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
	});

	it("expires immediately at agent_start if preparation used up the budget", async () => {
		const h = await setup(100, {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						vi.advanceTimersByTime(150);
					});
				},
			],
		});
		vi.useFakeTimers();
		const aborted: boolean[] = [];
		h.setResponses([
			(_context, options) => {
				aborted.push(options?.signal?.aborted ?? false);
				return fauxAssistantMessage("too late");
			},
		]);
		await h.session.prompt("go");
		expect(aborted).not.toContain(false);
		expect(h.notices).toEqual(["Request timed out after 100ms."]);
		expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("leaves no live timer after failed preparation and does not charge idle time to the next request", async () => {
		const h = await setup(100, {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						if (event.messageType === "user" && event.prompt === "invalid") {
							event.systemPromptOptions.sections["invalid section"] = "rejected during preparation";
						}
					});
				},
			],
		});
		vi.useFakeTimers();
		await expect(h.session.prompt("invalid")).rejects.toThrow("Invalid system prompt section name");
		expect(h.eventsOfType("agent_settled")).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(5000);
		h.setResponses([fauxAssistantMessage("recovered")]);
		await h.session.prompt("go");
		expect(h.session.getLastAssistantText()).toBe("recovered");
		expect(h.notices).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["steer", "followUp"] as const)("does not reset when Pi delivers a queued %s message", async (kind) => {
		const h = await setup(500);
		vi.useFakeTimers();
		h.setResponses([
			async () => {
				vi.advanceTimersByTime(300);
				await h.session[kind]("queued");
				return fauxAssistantMessage("first");
			},
			fauxAssistantMessage(fauxToolCall("time_remaining", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("go");
		expect(h.eventsOfType("tool_execution_end")[0].result.details).toEqual({
			remainingSeconds: 0.2,
			limitSeconds: 0.5,
		});
		expect(h.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it("does not restart the clock for a continuation requested before settlement", async () => {
		let continued = false;
		const h = await setup(500, {
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (continued) return;
						continued = true;
						vi.advanceTimersByTime(300);
						return {
							entries: [{ type: "custom_message", customType: "continue", content: "continue", display: false }],
							continue: true,
						};
					});
				},
			],
		});
		vi.useFakeTimers();
		h.setResponses([
			fauxAssistantMessage("first"),
			() => {
				vi.advanceTimersByTime(201);
				return fauxAssistantMessage("late");
			},
		]);
		await h.session.prompt("go");
		expect(h.eventsOfType("agent_start")).toHaveLength(2);
		expect(h.notices).toEqual(["Request timed out after 500ms."]);
		expect(h.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});

	it.each([100, 1000])(
		"counts retry backoff (%i ms) and the next attempt against the original limit",
		async (baseDelayMs) => {
			const h = await setup(500, { settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs } } });
			vi.useFakeTimers();
			const retry = Promise.withResolvers<void>();
			h.session.subscribe((event) => {
				if (event.type === "auto_retry_start") retry.resolve();
			});
			h.setResponses([
				() => {
					vi.advanceTimersByTime(300);
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
				},
				() => {
					vi.advanceTimersByTime(150);
					return fauxAssistantMessage("late");
				},
			]);
			const run = h.session.prompt("go");
			await retry.promise;
			await vi.advanceTimersByTimeAsync(Math.min(200, baseDelayMs));
			await run;
			expect(h.faux.state.callCount).toBe(baseDelayMs === 100 ? 2 : 1);
			expect(h.notices).toEqual(["Request timed out after 500ms."]);
			expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("warns the model and cancels streaming even with tools disabled, then accepts another prompt", async () => {
		const h = await setup(50, { initialActiveToolNames: [], allowedToolNames: [] });
		expect(h.session.getActiveToolNames()).toEqual([]);
		vi.useFakeTimers();
		let expired = false;
		let prompt = "";
		h.session.subscribe((event) => {
			if (event.type === "message_update" && !expired) {
				expired = true;
				vi.advanceTimersByTime(50);
			}
		});
		h.setResponses([
			(context) => {
				prompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage("partial reply");
			},
			fauxAssistantMessage("recovered"),
		]);
		await h.session.prompt("go");
		expect(prompt).toContain("50ms time limit");
		expect(prompt).toContain("If you exceed this time limit, Pi will terminate the request.");
		expect(prompt).toContain("Pi asks running tools to stop, but they may finish late.");
		expect(prompt).toContain("Avoid starting operations unlikely to finish in time");
		expect(prompt).not.toContain("time_remaining");
		expect(h.notices).toEqual(["Request timed out after 50ms."]);
		expect(h.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
		expect(h.eventsOfType("agent_end")[0].willRetry).toBe(false);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		await h.session.prompt("again");
		expect(h.session.getLastAssistantText()).toBe("recovered");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not retry a transient error after timeout", async () => {
		const h = await setup(50);
		vi.useFakeTimers();
		h.setResponses([
			() => {
				vi.advanceTimersByTime(50);
				throw new Error("overloaded_error");
			},
			fauxAssistantMessage("not reached"),
		]);
		await h.session.prompt("go");
		expect(h.notices).toEqual(["Request timed out after 50ms."]);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(h.getPendingResponseCount()).toBe(1);
	});

	it("signals a late tool, keeps batch results and never rearms on an already aborted continuation", async () => {
		const signals: boolean[] = [];
		const h = await setup(100, {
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
			(_context, options) => {
				// Stock Pi can still enter a follow-up request after tool results, with the aborted signal.
				signals.push(options?.signal?.aborted ?? false);
				vi.advanceTimersByTime(1000);
				return fauxAssistantMessage("cancelled");
			},
		]);
		await h.session.prompt("go");
		expect(signals).toEqual([true, true]);
		expect(h.notices).toEqual(["Request timed out after 100ms."]);
		expect(h.eventsOfType("turn_end")[0].toolResults.map(getMessageText)).toEqual(["late", "Operation aborted"]);
		expect(h.sessionManager.buildSessionContext().messages.filter((m) => m.role === "toolResult")).toHaveLength(2);
		expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("applies commands during a batch to the next request's clock, tool and prompt only", async () => {
		const h = await setup(100);
		vi.useFakeTimers();
		const tools: string[][] = [];
		const prompts: string[] = [];
		h.setResponses([
			async (context) => {
				tools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				prompts.push(getCurrentSystemPrompt(context.messages));
				await h.session.prompt("/turn-timeout off");
				vi.advanceTimersByTime(50);
				return fauxAssistantMessage(fauxToolCall("time_remaining", {}), { stopReason: "toolUse" });
			},
			(context) => {
				tools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				prompts.push(getCurrentSystemPrompt(context.messages));
				vi.advanceTimersByTime(25);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("go");
		expect(tools[0]).toContain("time_remaining");
		expect(tools[1]).toContain("time_remaining");
		expect(prompts[0]).toContain("100ms time limit");
		expect(prompts[1]).toContain("100ms time limit");
		expect(prompts[0]).toContain("Use time_remaining");
		expect(prompts[1]).toContain("Use time_remaining");
		expect(h.eventsOfType("turn_end")[0].toolResults[0].details).toMatchObject({
			remainingSeconds: 0.05,
			limitSeconds: 0.1,
		});
		expect(h.notices).toEqual(["Next request timeout: off (session)"]);
		h.setResponses([
			(context) => {
				tools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				prompts.push(getCurrentSystemPrompt(context.messages));
				vi.advanceTimersByTime(500);
				return fauxAssistantMessage("untimed");
			},
		]);
		await h.session.prompt("new request");
		expect(tools[2]).not.toContain("time_remaining");
		expect(prompts[2]).not.toContain("turn_timeout");
		expect(prompts[2]).not.toContain("Use time_remaining");
		expect(h.session.getLastAssistantText()).toBe("untimed");
	});

	it.each(["abort", "session_shutdown"] as const)(
		"clears the timer on %s without a timeout notice",
		async (action) => {
			const h = await setup(100);
			vi.useFakeTimers();
			let timerCount: number | undefined;
			h.setResponses([
				async () => {
					if (action === "abort") void h.session.abort();
					else
						await emitSessionShutdownEvent(h.session.extensionRunner, {
							type: "session_shutdown",
							reason: "quit",
						});
					timerCount = vi.getTimerCount();
					vi.advanceTimersByTime(1000);
					return fauxAssistantMessage("cancelled");
				},
			]);
			await h.session.prompt("go");
			expect(timerCount).toBe(0);
			expect(h.notices).toEqual([]);
		},
	);

	it("saves overrides across resume and branches, not forks, and restores off and reset after default changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-timeout-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const original = await setup(60000, { sessionManager: SessionManager.create(dir, dir) });
		await original.session.prompt("/turn-timeout 90s");
		original.setResponses([fauxAssistantMessage("ok")]);
		await original.session.prompt("go");
		const path = original.session.sessionFile!;
		const fork = await setup(undefined, { sessionManager: SessionManager.forkFrom(path, dir, dir) });
		await fork.session.prompt("/turn-timeout");
		expect(fork.notices).toEqual(["Request timeout: off (default)"]);
		expect(fork.session.getActiveToolNames()).not.toContain("time_remaining");
		const resume = async () => setup(30000, { sessionManager: SessionManager.open(path) });
		const resumed = await resume();
		await resumed.session.prompt("/turn-timeout");
		expect(resumed.notices).toEqual(["Request timeout: 90s (session)"]);
		expect(resumed.session.getActiveToolNames()).toContain("time_remaining");
		const excluded = await setup(30000, { sessionManager: SessionManager.open(path), excludedToolNames: ["time_*"] });
		expect(excluded.session.getActiveToolNames()).not.toContain("time_remaining");
		await resumed.session.prompt("/turn-timeout off");
		resumed.sessionManager.resetLeaf();
		resumed.sessionManager.appendCustomEntry("pi.turn-timeout", {
			sessionId: resumed.session.sessionId,
			timeoutMs: -1,
		});
		const off = await resume();
		await off.session.prompt("/turn-timeout");
		expect(off.notices).toEqual(["Request timeout: off (session)"]);
		expect(off.session.getActiveToolNames()).not.toContain("time_remaining");
		await off.session.prompt("/turn-timeout reset");
		const reset = await resume();
		await reset.session.prompt("/turn-timeout");
		expect(reset.notices).toEqual(["Request timeout: 30s (settings)"]);
		expect(reset.session.getActiveToolNames()).toContain("time_remaining");
		expect(reset.session.messages).toEqual([]);
	});

	it("keeps the clock hidden after explicit deactivation, without dropping the limit", async () => {
		const h = await setup(500, { settings: { defaultTools: ["-bash"] } });
		expect(h.session.getActiveToolNames()).toContain("time_remaining");
		h.session.setActiveToolsByName(["read"]);
		let prompt = "";
		h.setResponses([
			(context) => {
				prompt = getCurrentSystemPrompt(context.messages);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("go");
		expect(prompt).toContain("Plan your work within the remaining time.");
		expect(prompt).not.toContain("time_remaining");
		expect(h.session.getActiveToolNames()).toEqual(["read"]);
		await h.session.prompt("/turn-timeout");
		expect(h.notices).toEqual(["Request timeout: 500ms (settings)"]);
	});

	it("rejects malformed settings and invalid commands without replacing a valid override", async () => {
		const h = await setup(-1);
		expect(h.notices[0]).toContain("Invalid turnTimeoutMs");
		await h.session.prompt("/turn-timeout 1500ms");
		const count = h.sessionManager.getEntryCount();
		for (const value of ["90", "1.5ms", "-1s", "1ms extra", "2147483648ms", "2147484s"]) {
			await h.session.prompt(`/turn-timeout ${value}`);
			expect(h.notices.at(-1)).toContain("Usage:");
		}
		expect(h.sessionManager.getEntryCount()).toBe(count);
		await h.session.prompt("/turn-timeout");
		expect(h.notices.at(-1)).toBe("Request timeout: 1500ms (session)");
		expect(h.faux.state.callCount).toBe(0);
	});

	it("honors host tool restrictions and explicit default tool lists", async () => {
		for (const options of [
			{ allowedToolNames: ["read"] },
			{ excludedToolNames: ["time_*"] },
			{ settings: { defaultTools: [] } },
			{ settings: { defaultTools: ["read"] } },
			{ settings: { defaultTools: ["-time_remaining"] } },
		]) {
			const h = await setup(500, options);
			expect(h.session.getActiveToolNames()).not.toContain("time_remaining");
			await h.session.prompt("/turn-timeout off");
			await h.session.prompt("/turn-timeout 1s");
			expect(h.session.getCallableToolNames()).not.toContain("time_remaining");
		}
	});
});
