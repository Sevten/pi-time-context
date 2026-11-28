import { describe, expect, it } from "vitest";
import { computeFoldVisibility, computeUiStampAssociations } from "../src/state.js";
import { CARRIER_DECISION_ENTRY, UI_STAMP_ENTRY, type CarrierDecisionV1 } from "../src/types.js";
import { assistant, customEntry, messageEntry, toolResult, user } from "./helpers.js";

function branchOf(...entries: unknown[]) {
	return entries as Parameters<typeof computeFoldVisibility>[0];
}

function decision(carrierEntryId: string, stamped: boolean): CarrierDecisionV1 {
	return {
		version: 1,
		carrierEntryId,
		carrierKind: "user",
		firstSentAtMs: 0,
		checkpointIndex: 0,
		stamp: stamped ? {} : null,
	};
}

function decisionsMap(...decisions: CarrierDecisionV1[]) {
	return new Map(decisions.map((d) => [d.carrierEntryId, d]));
}

describe("computeFoldVisibility", () => {
	it("targets the only stamp when the branch has one", () => {
		const branch = branchOf(
			customEntry("s1", null, UI_STAMP_ENTRY, { version: 1, sentAtMs: 0 }),
			messageEntry("u1", "s1", user(1)),
		);
		expect(computeFoldVisibility(branch, new Map())).toEqual({
			lastStampId: "s1",
			lastStampedCarrierId: undefined,
		});
	});

	it("targets only the last stamp and last stamped carrier among many", () => {
		const branch = branchOf(
			customEntry("s1", null, UI_STAMP_ENTRY, { version: 1, sentAtMs: 0 }),
			messageEntry("u1", "s1", user(1)),
			customEntry("d1", "u1", CARRIER_DECISION_ENTRY, decision("u1", true)),
			messageEntry("a1", "d1", assistant(2)),
			customEntry("s2", "a1", UI_STAMP_ENTRY, { version: 1, sentAtMs: 3 }),
			messageEntry("u2", "s2", user(4)),
			customEntry("d2", "u2", CARRIER_DECISION_ENTRY, decision("u2", true)),
			messageEntry("a2", "d2", assistant(5)),
		);
		expect(computeFoldVisibility(branch, decisionsMap(decision("u1", true), decision("u2", true)))).toEqual({
			lastStampId: "s2",
			lastStampedCarrierId: "u2",
		});
	});

	it("ignores unstamped carrier decisions", () => {
		const branch = branchOf(
			messageEntry("u1", null, user(1)),
			customEntry("d1", "u1", CARRIER_DECISION_ENTRY, decision("u1", false)),
		);
		expect(computeFoldVisibility(branch, decisionsMap(decision("u1", false)))).toEqual({
			lastStampId: undefined,
			lastStampedCarrierId: undefined,
		});
	});

	it("ignores carrier decisions absent from the recovered map (off-branch)", () => {
		const branch = branchOf(
			messageEntry("u1", null, user(1)),
			customEntry("d1", "u1", CARRIER_DECISION_ENTRY, decision("u1", true)),
		);
		expect(computeFoldVisibility(branch, new Map())).toEqual({
			lastStampId: undefined,
			lastStampedCarrierId: undefined,
		});
	});

	it("empty branch has no fold targets", () => {
		expect(computeFoldVisibility(branchOf(), new Map())).toEqual({});
	});
});

describe("fold + association interplay", () => {
	it("the collapsed-render stamp resolves to its carrier like the historical behavior", () => {
		const branch = branchOf(
			customEntry("s1", null, UI_STAMP_ENTRY, { version: 1, sentAtMs: 0 }),
			messageEntry("u1", "s1", user(1)),
			customEntry("s2", "u1", UI_STAMP_ENTRY, { version: 1, sentAtMs: 2 }),
			messageEntry("u2", "s2", user(3)),
		);
		const fold = computeFoldVisibility(branch, new Map());
		const { stampToCarrier } = computeUiStampAssociations(branch);
		expect(fold.lastStampId).toBe("s2");
		expect(stampToCarrier.get("s2")).toBe("u2");
		// Historical stamp s1 keeps its association for expanded mode but is
		// not a fold target, so collapsed rendering drops it.
		expect(stampToCarrier.get("s1")).toBe("u1");
	});

	it("fold targets track the branch after a tree switch (orphan stamps included)", () => {
		const branch = branchOf(
			messageEntry("u1", null, user(1)),
			customEntry("s1", "u1", UI_STAMP_ENTRY, { version: 1, sentAtMs: 0 }),
			messageEntry("a1", "s1", assistant(2)),
			customEntry("s2", "a1", UI_STAMP_ENTRY, { version: 1, sentAtMs: 3 }),
			messageEntry("r1", "s2", toolResult(4, "tc1")),
		);
		const fold = computeFoldVisibility(branch, new Map());
		const { stampToCarrier } = computeUiStampAssociations(branch);
		// s2 is the last stamp and renders collapsed even though orphaned;
		// s1 is folded away.
		expect(fold.lastStampId).toBe("s2");
		expect(stampToCarrier.size).toBe(0);
	});
});
