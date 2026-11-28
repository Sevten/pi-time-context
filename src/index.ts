import type { BeforeAgentStartEvent, ContextEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { ActivityTracker } from "./activity-tracker.js";
import {
	associateCarrierMessages,
	findPreviousCompletedActivity,
	findTailCarrierGroup,
	selectCarrier,
} from "./carrier.js";
import { createCarrierDecision, createNullDecision } from "./checkpoint.js";
import { readClock, resolveTimeZone, systemClock, systemTimeZone } from "./clock.js";
import {
	type ConfigLoadResult,
	type TimeContextConfig,
	freezePolicy,
	isValidIntervalMinutes,
	loadConfig,
} from "./config.js";
import {
	buildInactiveShowReport,
	buildShowReport,
	globalConfigPath,
	parseIntervalValue,
	parseTimeConfigArgs,
	USAGE,
	writeGlobalConfig,
} from "./commands.js";
import { runTimeConfigMenu } from "./time-config-menu.js";
import { transformContextMessages } from "./context-transform.js";
import { copyForkMetadata } from "./fork-copy.js";
import { renderDecision, STAMP_MARKER, SYSTEM_PROMPT_NOTE } from "./renderer.js";
import { resolvePolicy } from "./policy-revisions.js";
import type {
	AgentMessage,
	AssistantMessageEvent,
	MessageEndEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "./pi-types.js";
import {
	carrierEntryIds,
	computeCoverageUntilMs,
	computeFoldVisibility,
	computeUiStampAssociations,
	isSessionMessageEntry,
	recoverState,
	extendRecoveredState,
} from "./state.js";
import { registerDecisionRenderer } from "./visibility.js";
import {
	ACTIVITY_FACTS_ENTRY,
	CARRIER_DECISION_ENTRY,
	POLICY_REVISIONS_ENTRY,
	SESSION_ANCHOR_ENTRY,
	type ActivityFactsV1,
	type CarrierAssociation,
	type CarrierDecisionV1,
	type Clock,
	type PolicyRevisionV1,
	type RecoveredState,
	type SessionAnchorV1,
	type TimePolicyV1,
	UI_STAMP_ENTRY,
	type UiStampV1,
} from "./types.js";

export interface RuntimeOptions {
	clock?: Clock;
	configLoader?: () => ConfigLoadResult;
	warn?: (message: string) => void;
	homeDirectory?: string;
	systemTimeZone?: () => string;
}

function emptyState(): RecoveredState {
	return {
		activitiesByKey: new Map(),
		decisionsByCarrierId: new Map(),
		lastStampedCheckpointIndex: 0,
		revisions: [],
	};
}

export class TimeContextRuntime {
	private readonly pi: ExtensionAPI;
	private readonly clock: Clock;
	private readonly configLoader: () => ConfigLoadResult;
	private readonly externalWarn?: (message: string) => void;
	private readonly homeDirectory?: string;
	private readonly systemTimeZone: () => string;
	private readonly warnings = new Set<string>();
	private readonly tracker: ActivityTracker;
	private state: RecoveredState = emptyState();
	private activationCarrierIds = new Set<string>();
	private baselinePending = false;
	private refreshedEntryCount = -1;
	private refreshedEntryTailId?: string;
	private refreshedBranchCount = -1;
	private refreshedBranchTailId?: string;
	/** Number of entries already folded into `state`; only the tail is re-scanned. */
	private scannedEntryCount = -1;
	private scannedEntryTailId?: string;
	/** False after a tree-shape change, when the incremental fold must be rebuilt from scratch. */
	private stateCacheValid = false;
	private uiStampToCarrier = new Map<string, string>();
	private carriersWithUiStamp = new Set<string>();
	/** Fold targets for collapsed rendering: the last UI stamp / stamped carrier on the branch. */
	private foldTargets: { lastStampId?: string; lastStampedCarrierId?: string } = {};
	/** Time zone of a predicted stamp whose anchor is not yet persisted. */
	private uiStampTimeZone?: string;
	/** Clock reading of the latest user submission, consumed by its message_end. */
	private pendingUserSentAtMs?: number;
	/** Cached config file load; invalidated after an explicit config write. */
	private cachedConfigLoad?: ConfigLoadResult;

	constructor(pi: ExtensionAPI, options: RuntimeOptions = {}) {
		this.pi = pi;
		this.clock = options.clock ?? systemClock;
		this.configLoader = options.configLoader ?? (() => loadConfig({ homeDirectory: this.homeDirectory }));
		this.externalWarn = options.warn;
		this.homeDirectory = options.homeDirectory;
		this.systemTimeZone = options.systemTimeZone ?? systemTimeZone;
		this.tracker = new ActivityTracker(this.clock, (message) => this.warn(message));
	}

	private warn(message: string): void {
		if (this.warnings.has(message)) return;
		this.warnings.add(message);
		if (this.externalWarn) {
			this.externalWarn(message);
		} else {
			console.warn(`[pi-time-context] ${message}`);
		}
	}

	private refresh(ctx: ExtensionContext, force = false): void {
		const entries = ctx.sessionManager.getEntries();
		const branch = ctx.sessionManager.getBranch();
		const entryTailId = entries.at(-1)?.id;
		const branchTailId = branch.at(-1)?.id;
		if (
			!force &&
			entries.length === this.refreshedEntryCount &&
			entryTailId === this.refreshedEntryTailId &&
			branch.length === this.refreshedBranchCount &&
			branchTailId === this.refreshedBranchTailId
		) {
			return;
		}

		// Append-only fast path: if the previously scanned prefix is unchanged
		// (same boundary entry id, count only grew), fold just the new tail into
		// the cached state instead of re-parsing the whole session file. Any
		// other shape change (tree switch, compaction rewrite) rebuilds fully.
		const canExtend =
			!force &&
			this.stateCacheValid &&
			entries.length > this.scannedEntryCount &&
			entries[this.scannedEntryCount - 1]?.id === this.scannedEntryTailId;
		if (canExtend && this.scannedEntryCount > 0) {
			this.state = extendRecoveredState(
				this.state,
				entries,
				this.scannedEntryCount,
				branch,
				(message) => this.warn(message),
			);
		} else {
			this.state = recoverState(entries, branch, (message) => this.warn(message));
		}
		this.stateCacheValid = true;
		this.scannedEntryCount = entries.length;
		this.scannedEntryTailId = entryTailId;
		const uiStamps = computeUiStampAssociations(branch);
		this.uiStampToCarrier = uiStamps.stampToCarrier;
		this.carriersWithUiStamp = uiStamps.carriersWithStamp;
		this.foldTargets = computeFoldVisibility(branch, this.state.decisionsByCarrierId);
		this.refreshedEntryCount = entries.length;
		this.refreshedEntryTailId = entryTailId;
		this.refreshedBranchCount = branch.length;
		this.refreshedBranchTailId = branchTailId;
	}

	private createAnchor(
		origin: SessionAnchorV1["origin"],
		t0Ms: number,
		ctx: ExtensionContext,
	): SessionAnchorV1 {
		const loaded = this.loadConfigWithWarnings();
		for (const warning of loaded.warnings) this.warn(warning);
		return {
			version: 1,
			t0Ms,
			origin,
			policy: freezePolicy(loaded.config, (message) => this.warn(message)),
		};
	}

	private persistDecision(decision: CarrierDecisionV1): void {
		if (this.state.decisionsByCarrierId.has(decision.carrierEntryId)) return;
		this.pi.appendEntry(CARRIER_DECISION_ENTRY, decision);
		this.state.decisionsByCarrierId.set(decision.carrierEntryId, decision);
		if (decision.stamp) {
			this.state.lastStampedCheckpointIndex = Math.max(
				this.state.lastStampedCheckpointIndex,
				decision.checkpointIndex,
			);
		}
	}

	async onSessionStart(event: SessionStartEvent, ctx: ExtensionContext): Promise<void> {
		this.tracker.reset();
		this.baselinePending = false;
		const loaded = this.loadConfigWithWarnings();
		for (const warning of loaded.warnings) this.warn(warning);
		if (event.reason === "fork" && event.previousSessionFile) {
			await copyForkMetadata({
				previousSessionFile: event.previousSessionFile,
				currentEntries: ctx.sessionManager.getEntries(),
				currentBranch: ctx.sessionManager.getBranch(),
				append: (customType, data) => this.pi.appendEntry(customType, data),
				warn: (message) => this.warn(message),
			});
		}
		this.refresh(ctx, true);
		const branch = ctx.sessionManager.getBranch();
		this.activationCarrierIds = carrierEntryIds(branch);
		const branchHasUser = branch.some(
			(entry) => isSessionMessageEntry(entry) && entry.message.role === "user",
		);
		this.baselinePending =
			event.reason !== "fork" &&
			this.state.anchor?.origin === "first_user_processed" &&
			!branchHasUser &&
			this.state.decisionsByCarrierId.size === 0;
	}

	onMessageEnd(event: MessageEndEvent, ctx: ExtensionContext): void {
		const processedAtMs = this.tracker.onMessageEnd(event.message);
		if (event.message.role !== "user" || processedAtMs === undefined) return;
		this.refresh(ctx);
		if (this.state.anchor) return;
		const hasHistoricalUser = ctx.sessionManager
			.getBranch()
			.some((entry) => isSessionMessageEntry(entry) && entry.message.role === "user");
		if (hasHistoricalUser) return;

		// The UI stamp predicted at input time uses the submission timestamp, so
		// the persisted anchor must use the same t0 — anchoring to the (later)
		// processing time would drift up to a minute across a minute boundary.
		const sentAtMs = this.pendingUserSentAtMs;
		this.pendingUserSentAtMs = undefined;
		const anchor = this.createAnchor("first_user_processed", sentAtMs ?? processedAtMs, ctx);
		this.pi.appendEntry(SESSION_ANCHOR_ENTRY, anchor);
		this.state.anchor = anchor;
		this.baselinePending = true;
	}

	/** Test/lookup view: whether a valid UI stamp precedes this carrier. */
	carrierHasUiStamp(carrierEntryId: string): boolean {
		return this.carriersWithUiStamp.has(carrierEntryId);
	}

	/** Whether this UI stamp entry should render in collapsed mode (only the branch's last one). */
	stampVisibleCollapsed(stampEntryId: string): boolean {
		return this.foldTargets.lastStampId === stampEntryId;
	}

	/** Whether this carrier decision should render in collapsed mode (only the branch's last stamped one). */
	carrierVisibleCollapsed(carrierEntryId: string): boolean {
		return this.foldTargets.lastStampedCarrierId === carrierEntryId;
	}

	/**
	 * The time zone the model context renders `atMs` in — the same resolvePolicy
	 * chain the context transform uses, so TUI lines match the model's view.
	 */
	timeZoneFor(atMs: number): string | undefined {
		const anchor = this.state.anchor;
		if (anchor) return resolvePolicy(anchor, this.state.revisions, atMs).timeZone;
		return this.uiStampTimeZone;
	}

	/**
	 * Append a self-contained UI stamp before the user message entry exists.
	 * The TUI renders a custom entry exactly once, at append time, so the entry
	 * must carry its display data: we predict the checkpoint stamp here with
	 * the same logic the context-time decision uses. Baseline stamps freeze to
	 * t0 exactly like the persisted decision. Steering inputs are stamped too,
	 * with the same user-carrier kind, so the UI stamp above the message and
	 * the model-side annotation stay identical.
	 */
	onInput(event: InputEvent, ctx: ExtensionContext): { action: "continue" } {
		const sentAtMs = readClock(this.clock);
		if (sentAtMs === undefined) return { action: "continue" };
		this.pendingUserSentAtMs = sentAtMs;
		this.refresh(ctx);
		this.followSystemTimeZone(sentAtMs);

		let anchor = this.state.anchor;
		let isBaseline = this.baselinePending;
		if (!anchor) {
			// First input of a fresh session: the anchor is created at message_end,
			// but its t0 will be this submission. Predict it so the very first
			// message already shows its stamp above.
			const hasHistoricalUser = ctx.sessionManager
				.getBranch()
				.some((entry) => isSessionMessageEntry(entry) && entry.message.role === "user");
			if (hasHistoricalUser || this.state.decisionsByCarrierId.size > 0) return { action: "continue" };
			anchor = {
				version: 1,
				t0Ms: sentAtMs,
				origin: "first_user_processed",
				policy: freezePolicy(this.loadConfigWithWarnings().config, (message) => this.warn(message)),
			};
			isBaseline = true;
		}

		const firstSentAtMs = isBaseline ? anchor.t0Ms : sentAtMs;
		const policy = resolvePolicy(anchor, this.state.revisions, firstSentAtMs);
		const previousActivity = isBaseline
			? undefined
			: findPreviousCompletedActivity(
				{
					messageIndex: -1,
					entryId: "ui-stamp-pending",
					kind: "user",
					message: { role: "user", content: "", timestamp: sentAtMs },
				},
				this.state.activitiesByKey,
			);
		const { decision } = createCarrierDecision({
			carrierEntryId: "ui-stamp-pending",
			carrierKind: "user",
			firstSentAtMs,
			t0Ms: anchor.t0Ms,
			policy,
			lastStampedCheckpointIndex: this.state.lastStampedCheckpointIndex,
			isBaseline,
			previousActivity,
		});
		if (!decision.stamp) return { action: "continue" };
		this.uiStampTimeZone = policy.timeZone;
		this.pi.appendEntry(UI_STAMP_ENTRY, {
			version: 1,
			sentAtMs: decision.firstSentAtMs,
			...(decision.stamp.elapsedMinutes !== undefined
				? { elapsedMinutes: decision.stamp.elapsedMinutes }
				: {}),
		} satisfies UiStampV1);
		return { action: "continue" };
	}

	onMessageStart(message: AgentMessage): void {
		this.tracker.onMessageStart(message);
	}

	onMessageUpdate(message: AgentMessage, event: AssistantMessageEvent): void {
		this.tracker.onMessageUpdate(message, event);
	}

	onToolStart(event: ToolExecutionStartEvent): void {
		this.tracker.onToolStart(event.toolCallId);
	}

	onToolEnd(event: ToolExecutionEndEvent): void {
		this.tracker.onToolEnd(event.toolCallId, event.isError);
	}

	private flushActivities(ctx: ExtensionContext): void {
		this.refresh(ctx);
		const activities = this.tracker.resolveActivities(
			ctx.sessionManager.getBranch(),
			this.state.activitiesByKey,
		);
		if (activities.length === 0) return;
		const facts = { version: 1, activities } satisfies ActivityFactsV1;
		this.pi.appendEntry(ACTIVITY_FACTS_ENTRY, facts);
		for (const activity of activities) this.state.activitiesByKey.set(activity.key, activity);
	}

	onTurnEnd(ctx: ExtensionContext): void {
		this.flushActivities(ctx);
	}

	onSessionShutdown(ctx: ExtensionContext): void {
		this.flushActivities(ctx);
	}

	onTreeChanged(ctx: ExtensionContext): void {
		// The active branch may have changed shape without the entry list moving;
		// branch-filtered activities/decisions in the cached state cannot be
		// re-validated incrementally, so force a full rebuild.
		this.stateCacheValid = false;
		this.refresh(ctx);
		for (const id of carrierEntryIds(ctx.sessionManager.getBranch())) this.activationCarrierIds.add(id);
	}

	private createDecisionsForNewGroup(
		group: readonly CarrierAssociation[],
		requestAtMs: number | undefined,
		ctx: ExtensionContext,
	): void {
		const eligible = group.filter(
			(carrier) =>
				!this.state.decisionsByCarrierId.has(carrier.entryId) &&
				!this.activationCarrierIds.has(carrier.entryId),
		);
		const selected =
			(this.baselinePending ? eligible.find((carrier) => carrier.kind === "user") : undefined) ??
			selectCarrier(eligible, this.state.activitiesByKey);
		if (!selected) return;

		let migrationCreated = false;
		if (!this.state.anchor) {
			if (requestAtMs === undefined) {
				this.warn("Clock is invalid; leaving this new carrier unstamped");
				for (const carrier of eligible) this.activationCarrierIds.add(carrier.entryId);
				return;
			}
			const anchor = this.createAnchor("legacy_activation", requestAtMs, ctx);
			this.pi.appendEntry(SESSION_ANCHOR_ENTRY, anchor);
			this.state.anchor = anchor;
			migrationCreated = true;
		}

		const anchor = this.state.anchor;
		if (!anchor) return;
		const isBaseline = migrationCreated || (this.baselinePending && selected.kind === "user");
		const firstSentAtMs = isBaseline ? anchor.t0Ms : (requestAtMs ?? anchor.t0Ms);
		const policy = resolvePolicy(anchor, this.state.revisions, firstSentAtMs);
		if (!isBaseline && requestAtMs === undefined) {
			this.warn("Clock is invalid; persisting a null decision for this carrier");
			this.persistDecision(
				createNullDecision(selected.entryId, selected.kind, firstSentAtMs, anchor.t0Ms, policy),
			);
		} else {
			const result = createCarrierDecision({
				carrierEntryId: selected.entryId,
				carrierKind: selected.kind,
				firstSentAtMs,
				t0Ms: anchor.t0Ms,
				policy,
				lastStampedCheckpointIndex: this.state.lastStampedCheckpointIndex,
				isBaseline,
				previousActivity: findPreviousCompletedActivity(selected, this.state.activitiesByKey),
			});
			if (result.clockAnomaly) {
				this.warn("System clock moved backwards; stamp checkpoint index regressed and user_idle_for was omitted");
			}
			this.persistDecision(result.decision);
		}

		for (const carrier of eligible) {
			if (carrier.entryId === selected.entryId) continue;
			this.persistDecision(
				createNullDecision(carrier.entryId, carrier.kind, requestAtMs ?? anchor.t0Ms, anchor.t0Ms, policy),
			);
		}
		for (const carrier of eligible) this.activationCarrierIds.add(carrier.entryId);
		if (isBaseline) this.baselinePending = false;
	}

	onContext(event: ContextEvent, ctx: ExtensionContext): { messages: typeof event.messages } {
		const requestAtMs = readClock(this.clock);
		if (requestAtMs === undefined) this.warn("Clock returned an invalid provider request time");
		this.tracker.noteContextRequest(requestAtMs);
		this.refresh(ctx);
		if (requestAtMs !== undefined) this.followSystemTimeZone(requestAtMs);
		const associations = associateCarrierMessages(event.messages, ctx.sessionManager.getBranch());
		const group = findTailCarrierGroup(event.messages, associations);
		this.createDecisionsForNewGroup(group, requestAtMs, ctx);

		const anchor = this.state.anchor;
		if (!anchor) return { messages: [...event.messages] };
		return {
			messages: transformContextMessages(
				event.messages,
				associations,
				this.state.decisionsByCarrierId,
				anchor,
				this.state.revisions,
				computeCoverageUntilMs(ctx.sessionManager.getBranch(), this.state.activitiesByKey),
			),
		};
	}

	/**
	 * Append the ⟦TIME⟧ explanation to the system prompt exactly once per
	 * session; the marker substring makes the append idempotent across repeated
	 * before_agent_start firings.
	 */
	onBeforeAgentStart(event: BeforeAgentStartEvent): { systemPrompt: string } | undefined {
		if (event.systemPrompt.includes(STAMP_MARKER)) return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${SYSTEM_PROMPT_NOTE}` };
	}

	/**
	 * With no pinned zone (timeZone "local"), follow system zone changes made
	 * mid-session by recording a revision effective at `atMs`. Stamps already
	 * sent keep the zone they were rendered in.
	 */
	private followSystemTimeZone(atMs: number): void {
		const anchor = this.state.anchor;
		// Cached load: the config file is only re-read after an explicit write
		// through this runtime, not on every input/context event.
		if (!anchor || this.loadConfigWithWarnings().config.timeZone !== "local") return;
		const zone = this.systemTimeZone();
		const policy = resolvePolicy(anchor, this.state.revisions, atMs);
		if (zone === policy.timeZone || !resolveTimeZone(zone)) return;
		this.appendRevision({ ...policy, timeZone: zone }, "system", atMs);
	}

	private appendRevision(
		policy: TimePolicyV1,
		source: PolicyRevisionV1["source"] = "command",
		effectiveFromMs = readClock(this.clock),
	): void {
		if (effectiveFromMs === undefined) {
			this.warn("Clock is invalid; policy revision was not recorded");
			return;
		}
		const revision: PolicyRevisionV1 = {
			version: 1,
			effectiveFromMs,
			policy,
			source,
		};
		this.pi.appendEntry(POLICY_REVISIONS_ENTRY, revision);
		this.state.revisions = [...this.state.revisions, revision].sort(
			(a, b) => a.effectiveFromMs - b.effectiveFromMs,
		);
	}

	private currentEffectivePolicy(): { anchor: SessionAnchorV1; policy: TimePolicyV1 } | undefined {
		if (!this.state.anchor) return undefined;
		const nowMs = readClock(this.clock);
		if (nowMs === undefined) return undefined;
		return { anchor: this.state.anchor, policy: resolvePolicy(this.state.anchor, this.state.revisions, nowMs) };
	}

	private loadConfigWithWarnings(): ConfigLoadResult {
		if (!this.cachedConfigLoad) this.cachedConfigLoad = this.configLoader();
		for (const warning of this.cachedConfigLoad.warnings) this.warn(warning);
		return this.cachedConfigLoad;
	}

	private loadCurrentConfig(ctx: ExtensionContext): TimeContextConfig {
		const effective = this.currentEffectivePolicy();
		if (effective) {
			return {
				checkpointIntervalMinutes: Math.round(effective.policy.checkpointIntervalMs / 60_000),
				previousActivityThresholdMinutes: Math.round(effective.policy.previousActivityThresholdMs / 60_000),
				timeZone: effective.policy.timeZone,
				stampEveryMessage: effective.policy.stampEveryMessage,
			};
		}
		const loaded = this.loadConfigWithWarnings();
		for (const warning of loaded.warnings) this.warn(warning);
		return loaded.config;
	}

	private computeChange(
		action: "interval" | "threshold" | "tz",
		currentConfig: TimeContextConfig,
		value: { minutes?: number; timeZone?: string; every?: boolean },
	): { patch: Partial<TimeContextConfig>; nextPolicy: TimePolicyV1; error?: string } {
		const base = freezePolicy(currentConfig, (message) => this.warn(message));
		if (action === "interval") {
			if (value.every === true) {
				return { patch: { stampEveryMessage: true }, nextPolicy: { ...base, stampEveryMessage: true } };
			}
			const minutes = value.minutes;
			if (minutes === undefined || !isValidIntervalMinutes(minutes)) {
				return { patch: {}, nextPolicy: base, error: 'Interval must be an integer between 1 and 10080 minutes, or "every"' };
			}
			return {
				patch: { checkpointIntervalMinutes: minutes, stampEveryMessage: false },
				nextPolicy: { ...base, checkpointIntervalMs: minutes * 60_000, stampEveryMessage: false },
			};
		}
		if (action === "threshold") {
			const minutes = value.minutes;
			if (minutes === undefined || !isValidIntervalMinutes(minutes)) {
				return { patch: {}, nextPolicy: base, error: "Threshold must be an integer between 1 and 10080 minutes" };
			}
			return {
				patch: { previousActivityThresholdMinutes: minutes },
				nextPolicy: { ...base, previousActivityThresholdMs: minutes * 60_000 },
			};
		}
		const requested = value.timeZone ?? "";
		const resolved = resolveTimeZone(requested);
		if (!resolved) {
			return { patch: {}, nextPolicy: base, error: `Unrecognized time zone "${requested}" (use local, UTC, or an IANA name)` };
		}
		return { patch: { timeZone: requested }, nextPolicy: { ...base, timeZone: resolved } };
	}

	private commitChange(
		effective: { anchor: SessionAnchorV1; policy: TimePolicyV1 } | undefined,
		change: { patch: Partial<TimeContextConfig>; nextPolicy: TimePolicyV1 },
		action: "interval" | "threshold" | "tz",
	): { summary: string } | { error: string } {
		const targetPath = globalConfigPath({ homeDirectory: this.homeDirectory });
		try {
			writeGlobalConfig(targetPath, change.patch);
			this.cachedConfigLoad = undefined;
		} catch (error) {
			return { error: `Failed to write ${targetPath}: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (effective) this.appendRevision(change.nextPolicy);
		const policy = change.nextPolicy;
		const summary =
			action === "tz"
				? `Time zone: ${policy.timeZone}`
				: action === "interval"
					? `Checkpoint interval: ${policy.stampEveryMessage ? "every message" : `${Math.round(policy.checkpointIntervalMs / 60_000)} minutes`}`
					: `Previous-activity threshold: ${Math.round(policy.previousActivityThresholdMs / 60_000)} minutes`;
		const scopeNote = effective
			? "written to the global config; applies to subsequent messages"
			: "written to the global config; takes effect when the session activates (first user message)";
		return { summary: `${summary} (${scopeNote})` };
	}

	private showReport(ctx: ExtensionCommandContext): void {
		const nowMs = readClock(this.clock);
		if (nowMs === undefined || !this.state.anchor) {
			ctx.ui.notify(
				buildInactiveShowReport(() => this.loadConfigWithWarnings().config),
			);
			return;
		}
		ctx.ui.notify(
			buildShowReport({
				anchor: this.state.anchor,
				revisions: this.state.revisions,
				decisions: [...this.state.decisionsByCarrierId.values()],
				nowMs,
			}),
		);
	}

	private async runInteractiveMenu(ctx: ExtensionCommandContext): Promise<void> {
		await runTimeConfigMenu(ctx, {
			loadConfig: () => this.loadCurrentConfig(ctx),
			commit: (action, value) => {
				const effective = this.currentEffectivePolicy();
				const config = this.loadCurrentConfig(ctx);
				const change = this.computeChange(action, config, value);
				if (change.error) return { error: change.error };
				return this.commitChange(effective, change, action);
			},
		});
	}

	async handleTimeConfig(args: string, ctx: ExtensionCommandContext): Promise<void> {
		if (args.trim() === "") {
			if (ctx.hasUI) {
				await this.runInteractiveMenu(ctx);
				return;
			}
			ctx.ui.notify(
				"Interactive UI is unavailable in this mode; use subcommands:\n\n" + USAGE,
				"warning",
			);
			return;
		}
		const parsed = parseTimeConfigArgs(args);
		if (!parsed.args) {
			ctx.ui.notify(parsed.error ?? "Failed to parse arguments", "error");
			return;
		}
		const { action } = parsed.args;

		if (action === "show") {
			this.showReport(ctx);
			return;
		}

		const effective = this.currentEffectivePolicy();
		const currentConfig = this.loadCurrentConfig(ctx);

		const raw = parsed.args.value ?? "";
		const value =
			action === "tz"
				? { timeZone: raw }
				: action === "interval" && raw.toLowerCase() === "every"
					? { every: true as const }
					: { minutes: parseIntervalValue(raw) };
		const change = this.computeChange(action, currentConfig, value);
		if (change.error) {
			ctx.ui.notify(change.error, "error");
			return;
		}
		const result = this.commitChange(effective, change, action);
		if ("error" in result) {
			ctx.ui.notify(result.error, "error");
			return;
		}
		ctx.ui.notify(result.summary);
	}
}

export function registerTimeContextExtension(pi: ExtensionAPI, options: RuntimeOptions = {}): TimeContextRuntime {
	const runtime = new TimeContextRuntime(pi, options);
	registerDecisionRenderer(pi, {
		hasPrecedingStamp: (carrierEntryId) => runtime.carrierHasUiStamp(carrierEntryId),
		timeZoneFor: (atMs) => runtime.timeZoneFor(atMs),
		stampVisibleCollapsed: (entryId) => runtime.stampVisibleCollapsed(entryId),
		carrierVisibleCollapsed: (entryId) => runtime.carrierVisibleCollapsed(entryId),
	});
	pi.registerCommand("time-config", {
		description: "Modify pi-time-context settings",
		handler: (args, ctx) => runtime.handleTimeConfig(args, ctx),
	});
	pi.on("session_start", (event, ctx) => runtime.onSessionStart(event, ctx));
	pi.on("session_tree", (_event, ctx) => runtime.onTreeChanged(ctx));
	pi.on("before_agent_start", (event) => runtime.onBeforeAgentStart(event));
	pi.on("input", (event, ctx) => runtime.onInput(event, ctx));
	pi.on("context", (event, ctx) => runtime.onContext(event, ctx));
	pi.on("message_start", (event) => runtime.onMessageStart(event.message));
	pi.on("message_update", (event) => runtime.onMessageUpdate(event.message, event.assistantMessageEvent));
	pi.on("message_end", (event, ctx) => runtime.onMessageEnd(event, ctx));
	pi.on("tool_execution_start", (event) => runtime.onToolStart(event));
	pi.on("tool_execution_end", (event) => runtime.onToolEnd(event));
	pi.on("turn_end", (_event, ctx) => runtime.onTurnEnd(ctx));
	pi.on("session_shutdown", (_event, ctx) => runtime.onSessionShutdown(ctx));
	return runtime;
}

export default function piTimeContext(pi: ExtensionAPI): void {
	registerTimeContextExtension(pi);
}
