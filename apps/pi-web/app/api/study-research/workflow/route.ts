import { startupRouteRefusal } from "@/lib/startup-route-admission";
import { isApiRequestAllowed } from "@/lib/request-security";
import { readStudyRequest, studyApiError, studyText } from "@/lib/study-api-request";
import { cancelStudyWorkflowTask, listStudyWorkflowTasks, prepareStudyWorkflowTask, startStudyWorkflowTask, statusStudyWorkflowTask } from "@/lib/study-workflow-tasks";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function GET(request:Request){
  const startupRefusal = startupRouteRefusal("/api/study-research"); if (startupRefusal) return startupRefusal;
if(!isApiRequestAllowed(request))return Response.json({error:"Untrusted request"},{status:403});try{const url=new URL(request.url),sessionId=studyText(url.searchParams.get("sessionId"),"sessionId"),taskId=url.searchParams.get("taskId");return Response.json(taskId?await statusStudyWorkflowTask(sessionId,studyText(taskId,"taskId")):await listStudyWorkflowTasks(sessionId),{headers:{"cache-control":"no-store"}});}catch(error){return studyApiError(error);}}
export async function POST(request:Request){
  const startupRefusal = startupRouteRefusal("/api/study-research"); if (startupRefusal) return startupRefusal;
if(!isApiRequestAllowed(request))return Response.json({error:"Untrusted request"},{status:403});try{const input=await readStudyRequest(request),sessionId=studyText(input.sessionId,"sessionId");if(input.action==="prepare"){if(Object.keys(input).some(key=>!["sessionId","action","question","sourceIds"].includes(key)))throw new Error("Prepare accepts question and current source IDs only");return Response.json(await prepareStudyWorkflowTask(sessionId,{question:studyText(input.question,"question",16000),...(input.sourceIds===undefined?{}:{sourceIds:input.sourceIds as string[]})}));}if(Object.keys(input).some(key=>!["sessionId","action","taskId"].includes(key)))throw new Error("Select the prepared task only");const taskId=studyText(input.taskId,"taskId");if(input.action==="start")return Response.json(await startStudyWorkflowTask(sessionId,taskId));if(input.action==="status")return Response.json(await statusStudyWorkflowTask(sessionId,taskId));if(input.action==="cancel")return Response.json(await cancelStudyWorkflowTask(sessionId,taskId));throw new Error("Unknown Study Workflow action");}catch(error){return studyApiError(error);}}
