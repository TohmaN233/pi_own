import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const severities = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

export function evaluateProductionAudit(report) {
	if (report.auditReportVersion !== 2 || !report.vulnerabilities || report.error) {
		throw new Error(`Invalid npm audit report: ${JSON.stringify(report.error ?? report)}`);
	}
	const failures = [];
	for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
		if (!(vulnerability.severity in severities) || !Array.isArray(vulnerability.via)) {
			throw new Error(`Malformed npm audit entry: ${name}`);
		}
		if (severities[vulnerability.severity] < severities.moderate) continue;
		failures.push(name);
	}
	return { failures };
}

export function auditProduction(cwd = process.cwd()) {
	const args = ["audit", "--omit=dev", "--audit-level=moderate", "--json"];
	const result = spawnSync(process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "npm", process.platform === "win32" ? ["/d", "/s", "/c", "npm audit --omit=dev --audit-level=moderate --json"] : args, {
		cwd,
		encoding: "utf8",
		timeout: 120_000,
		maxBuffer: 8 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	if (result.signal || ![0, 1].includes(result.status)) {
		throw new Error(`npm audit failed (${result.status ?? result.signal}): ${result.stderr || result.stdout}`);
	}
	const report = JSON.parse(result.stdout);
	const decision = evaluateProductionAudit(report);
	mkdirSync(resolve(cwd, ".artifacts"), { recursive: true });
	writeFileSync(resolve(cwd, ".artifacts/npm-audit-production.json"), `${JSON.stringify(report, null, 2)}\n`);
	console.log(JSON.stringify(report, null, 2));
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Production audit found ${decision.failures.length} blocking entries.\n`);
	}
	if (decision.failures.length) throw new Error(`Production dependency audit failed: ${decision.failures.join(", ")}`);
	console.log("Production audit passed; complete findings remain in the report.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) auditProduction();
