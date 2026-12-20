import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { studyContext } from "./study-research-service";

const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const question = Type.Object({
  prompt: text(2000),
  choices: Type.Array(text(800), { minItems: 2, maxItems: 5 }),
  correct: Type.Integer({ minimum: 0, maximum: 4, description: "Zero-based correct choice." }),
  feedback: text(2000),
}, { additionalProperties: false });

export function registerStudyLearningExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "study_training",
    label: "理解训练",
    description: "Submit a plan only for a training ID explicitly started by the learner. Use the learner's goal and language. For each prerequisite in order, author a diagnostic probe, a targeted explanation, and a different check. A correct confident probe can skip the explanation. Author one transfer question in a genuinely different situation without naming which method to use. When using project sources, include reasoning chains whose distinct premises together imply the conclusion, anchored to exact sourceId, sourceHash and zero-based chunk offset obtained from study_paper. If no source supports a chain, omit it. Save all answers in this tool only, then tell the learner to open the training panel. This tool cannot start training, answer questions or rate cards.",
    parameters: Type.Object({
      action: Type.Literal("submit_plan"),
      trainingId: text(128),
      steps: Type.Array(Type.Object({
        title: text(180), prerequisites: Type.Array(Type.Integer({ minimum: 0, maximum: 5 }), {
          maxItems: 5, description: "Indexes (zero-based) of earlier steps that this step directly requires.",
        }),
        probe: question, explanation: text(4000), check: question,
      }, { additionalProperties: false }), { minItems: 1, maxItems: 6 }),
      transfer: question,
      chains: Type.Array(Type.Object({
        premises: Type.Array(text(800), { minItems: 2, maxItems: 5 }),
        conclusion: text(1200),
        evidence: Type.Object({ sourceId: text(128), sourceHash: text(128), offset: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
      }, { additionalProperties: false }), { maxItems: 5 }),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, context) {
      signal?.throwIfAborted();
      const { host, scope } = await studyContext(context.sessionManager.getSessionId());
      signal?.throwIfAborted();
      const { trainingId, steps, transfer, chains } = params;
      host.learning.submitPlan(scope, trainingId, { steps, transfer, chains });
      return { content: [{ type: "text", text: "训练计划已保存。请在理解训练面板开始答题。" }], details: {} };
    },
  });
}
