import assert from "node:assert/strict";
import test from "node:test";
import { evaluateProductionAudit } from "./audit-production.mjs";

function fixture() {
	return {
		report: {
			auditReportVersion: 2,
			vulnerabilities: {
				"node-forge": {
					name: "node-forge", severity: "high", isDirect: false, fixAvailable: false,
					nodes: ["node_modules/node-forge"], effects: ["@earendil-works/gondolin"],
					via: [{ name: "node-forge", url: "https://github.com/advisories/GHSA-86w9-cpqp-85rv", severity: "high" }],
				},
				"@earendil-works/gondolin": {
					name: "@earendil-works/gondolin", severity: "high", fixAvailable: false,
					nodes: ["node_modules/@earendil-works/gondolin"], via: ["node-forge"],
				},
			},
		},
	};
}

test("the previously exempt Gondolin report now blocks publication and stays intact", () => {
	const { report } = fixture(), original = structuredClone(report);
	assert.deepEqual(evaluateProductionAudit(report).failures, ["node-forge", "@earendil-works/gondolin"]);
	assert.deepEqual(report, original);
});

test("the threshold includes moderate findings and skips only low and informational entries", () => {
	const vulnerabilities = Object.fromEntries(["info", "low", "moderate", "high", "critical"].map(severity => [severity, { severity, via: [] }]));
	assert.deepEqual(evaluateProductionAudit({ auditReportVersion: 2, vulnerabilities }).failures, ["moderate", "high", "critical"]);
});

test("fixable source-map findings still fail, and invalid registry reports fail visibly", () => {
	const report = { auditReportVersion: 2, vulnerabilities: {} };
	report.vulnerabilities["source-map-js"] = { severity: "high", via: [{ url: "https://github.com/advisories/GHSA-68fv-2mgg-jv7q" }], fixAvailable: true };
	assert.deepEqual(evaluateProductionAudit(report).failures, ["source-map-js"]);
	assert.throws(() => evaluateProductionAudit({ error: { code: "EAUDIT" } }), /Invalid npm audit/);
	assert.throws(() => evaluateProductionAudit({ auditReportVersion: 2, vulnerabilities: { bad: { severity: "unknown", via: [] } } }), /Malformed/);
});
