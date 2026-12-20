import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { getAgentDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { EvolutionStore } from "../../../packages/coding-agent/src/core/harness-evolution/store.ts";
import type { EvolutionContext, EvolutionSignal } from "../../../packages/coding-agent/src/core/harness-evolution/types.ts";
import { courseQualityModelFingerprint } from "./course-quality-review";
import { getLiveModePackSnapshot, getRpcSession } from "./rpc-manager";
import type { CourseWorkflowDomainOptions } from "./course-workflow-domain";

const identifier = Type.String({minLength:1,maxLength:4096,pattern:"\\S"});
export const COURSE_WORKFLOW_QUALITY_SELECTION_SCHEMA = Type.Object({
  providerId:Type.String({minLength:1,maxLength:256,pattern:"\\S"}),
  constraintReferences:Type.Optional(Type.Array(Type.Object({signalId:identifier,excerpt:Type.Optional(Type.String({minLength:1,maxLength:1000,pattern:"\\S"}))},{additionalProperties:false}),{maxItems:8})),
},{additionalProperties:false});
export type CourseWorkflowQualitySelection = Static<typeof COURSE_WORKFLOW_QUALITY_SELECTION_SCHEMA>;
const validator = Compile(COURSE_WORKFLOW_QUALITY_SELECTION_SCHEMA);
export function parseCourseWorkflowQualitySelection(value: unknown): CourseWorkflowQualitySelection {
  if (!validator.Check(value)) throw new Error(`Invalid course reviewer selection: ${validator.Errors(value).map(error=>error.message).join("; ")}`);
  return structuredClone(value);
}
type Binding = { provider: string; model_id: string; thinking: string; fingerprint: string };
type Model = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
interface Dependencies {
  providers(): Promise<{ id: string; enabled?: boolean; binding?: Binding }[]>;
  model(provider: string, id: string): Model | undefined;
  fingerprint(model: Model): Promise<string>;
  signal(id: string): EvolutionSignal | null;
}
type ReviewSettings = {providers:Awaited<ReturnType<Dependencies["providers"]>>;routing:{version?:number;selection_mode?:string;routes?:{review?:{provider_id?:string;role?:string}}}};
export interface CourseWorkflowReviewerSelection {source:"explicit"|"routing.routes.review";providerId:string;workflowRevision?:string}

export async function readConfiguredCourseReviewSettings(agentDir: string, environment: Record<string,string|undefined> = process.env): Promise<ReviewSettings> {
  const {resolveStateDirectory,validateSettings} = await import("pi-caw/lib/settings.mjs");
  const value = JSON.parse(await readFile(join(resolveStateDirectory(agentDir,environment),"settings.json"),"utf8"));
  const settings = validateSettings(value) as ReviewSettings;
  return {providers:settings.providers,routing:settings.routing};
}
export async function readConfiguredCourseReviewProviders(agentDir: string, environment: Record<string,string|undefined> = process.env) {
  return (await readConfiguredCourseReviewSettings(agentDir,environment)).providers;
}

/** Model tools select existing configuration and source IDs; they cannot author teacher constraints. */
export async function resolveCourseWorkflowQualitySelection(selection: CourseWorkflowQualitySelection, context: EvolutionContext, dependencies: Dependencies): Promise<NonNullable<CourseWorkflowDomainOptions["qualityReviewer"]>> {
  selection = parseCourseWorkflowQualitySelection(selection);
  if (!selection || typeof selection.providerId !== "string" || !selection.providerId.trim() || selection.providerId.length > 256) throw new Error("Select an existing configured reviewer Provider ID");
  const provider = (await dependencies.providers()).find(item=>item.id === selection.providerId);
  if (!provider?.binding || provider.enabled === false) throw new Error("Configured reviewer Provider is missing, disabled or unbound");
  const binding = provider.binding, model = dependencies.model(binding.provider,binding.model_id);
  if (!model || !model.input.includes("image")) throw new Error("Configured reviewer requires an available vision model");
  if (/astra/iu.test(model.id) || /luna/iu.test(model.id) && binding.thinking !== "max") throw new Error("Reviewer cannot use Astra; Luna requires max");
  if (!getSupportedThinkingLevels(model).some(level=>level === binding.thinking)) throw new Error("Configured reviewer thinking level is unsupported by the current model");
  if (await dependencies.fingerprint(model) !== binding.fingerprint) throw new Error("Configured reviewer binding is stale; rebind that Provider before starting");
  const references = selection.constraintReferences ?? [];
  if (!Array.isArray(references) || references.length > 8 || new Set(references.map(item=>item.signalId)).size !== references.length) throw new Error("Select at most eight distinct teacher correction references");
  const teacherConstraints = references.map(reference=>{
    if (!reference || typeof reference.signalId !== "string" || !reference.signalId.trim()) throw new Error("Teacher constraint requires its exact signal ID");
    const signal = dependencies.signal(reference.signalId);
    if (!signal || signal.kind !== "human_correction") throw new Error("Teacher constraints require existing human correction evidence");
    if (signal.context.project !== context.project || signal.context.domain !== context.domain) throw new Error("Teacher correction belongs to another project or mode");
    if (reference.excerpt !== undefined && (typeof reference.excerpt !== "string" || !reference.excerpt.trim() || !signal.note.includes(reference.excerpt))) throw new Error("Teacher focus must be a verbatim excerpt of the full correction");
    return {signalId:signal.id,feedback:signal.note,...(reference.excerpt === undefined ? {} : {focusExcerpt:reference.excerpt})};
  });
  return {provider:binding.provider,id:binding.model_id,thinkingLevel:binding.thinking,modelSha256:courseQualityModelFingerprint(model),teacherConstraints};
}

/** Only an existing automatic review route may supply an omitted selection. */
export async function resolveCourseWorkflowQualityBinding(selection:CourseWorkflowQualitySelection|undefined,context:EvolutionContext,dependencies:Omit<Dependencies,"providers">&{settings():Promise<ReviewSettings>}) {
  const settings=await dependencies.settings();
  const route=settings.routing;
  if(selection===undefined && (route.version!==1 || route.selection_mode!=="automatic" || !route.routes?.review?.provider_id?.trim()))
    throw Object.assign(new Error("Configure an automatic review route with an existing enabled, bound reviewer Provider, or supply qualityReview.providerId explicitly"),{code:"COURSE_QUALITY_REVIEWER_REQUIRED"});
  const selected=selection===undefined ? {providerId:route.routes!.review!.provider_id!} : parseCourseWorkflowQualitySelection(selection);
  const reviewer=await resolveCourseWorkflowQualitySelection(selected,context,{...dependencies,providers:async()=>settings.providers});
  return {reviewer,selection:{source:selection===undefined?"routing.routes.review":"explicit",providerId:selected.providerId} as CourseWorkflowReviewerSelection};
}

/** One settings file and exact indexed feedback IDs; no history or workspace search. */
export async function prepareCourseWorkflowQualityBinding(sessionId: string, cwd: string, selection?: CourseWorkflowQualitySelection) {
  const wrapper = getRpcSession(sessionId), mode = getLiveModePackSnapshot(sessionId);
  if (!wrapper?.isAlive() || !mode) throw new Error("Course reviewer selection requires the current live Mode Pack session");
  const runtime = wrapper.inner.modelRuntime as ModelRuntime;
  const references = selection?.constraintReferences ?? [];
  const store = references.length ? new EvolutionStore(join(getAgentDir(),"harness-evolution.sqlite"),{readOnly:true}) : null;
  try {
    const evolutionContext={project:resolve(cwd),domain:mode.profileId};
    const binding=await resolveCourseWorkflowQualityBinding(selection,evolutionContext,{
      settings:()=>readConfiguredCourseReviewSettings(getAgentDir()),
      model:(provider,id)=>runtime.getModel(provider,id),
      fingerprint:async model=>(await import("pi-caw/lib/models.mjs")).modelFingerprint(model),
      signal:id=>store!.reflectionSignal(id),
    });
    if(getLiveModePackSnapshot(sessionId)?.profileId!==mode.profileId)throw new Error("Current Mode Pack changed during Course reviewer preparation; prepare the task again");
    return {...binding,evolutionContext};
  } finally {store?.close();}
}
export async function prepareCourseWorkflowQualitySelection(sessionId:string,cwd:string,selection:CourseWorkflowQualitySelection) {
  return (await prepareCourseWorkflowQualityBinding(sessionId,cwd,selection)).reviewer;
}
