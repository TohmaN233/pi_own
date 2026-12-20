import { isApiRequestAllowed } from "@/lib/request-security";
import { startupRouteRefusal } from "@/lib/startup-route-admission";
import { readStudyRequest, studyApiError, studyInteger, studyText } from "@/lib/study-api-request";
import { scheduleStudyReview } from "@/lib/study-fsrs";
import { studyContext } from "@/lib/study-research-service";
import { isStudyBrowserMutation } from "@/lib/study-user-action";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const refused = startupRouteRefusal("/api/study-research");
  if (refused) return refused;
  if (!isApiRequestAllowed(request)) return Response.json({ error: "Untrusted request" }, { status: 403 });
  try {
    const id = studyText(new URL(request.url).searchParams.get("sessionId"), "sessionId");
    const { host, scope } = await studyContext(id);
    return Response.json(host.learning.read(scope), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return studyApiError(error);
  }
}

export async function POST(request: Request) {
  const refused = startupRouteRefusal("/api/study-research");
  if (refused) return refused;
  if (!isStudyBrowserMutation(request)) return Response.json({ error: "请从学习工作区操作。" }, { status: 403 });
  try {
    const input = await readStudyRequest(request);
    const id = studyText(input.sessionId, "sessionId");
    const { host, scope } = await studyContext(id, studyInteger(input.expectedPhaseRevision, "expectedPhaseRevision", 1));
    const learning = host.learning;
    if (input.action === "start") {
      return Response.json(learning.start(scope, studyText(input.goal, "goal", 1000).trim(), studyText(input.requestId, "requestId", 128)));
    }
    const revision = studyInteger(input.expectedRevision, "expectedRevision", 1);
    if (input.action === "answer" || input.action === "cancel") {
      const trainingId = studyText(input.trainingId, "trainingId");
      return Response.json(input.action === "cancel" ? learning.cancel(scope, trainingId, revision) :
        learning.answer(scope, trainingId, revision, studyInteger(input.choice, "choice", 0, 4),
          input.confidence === undefined ? undefined : studyInteger(input.confidence, "confidence", 0, 100),
          input.reasoning === undefined ? undefined : studyText(input.reasoning, "reasoning", 2000)));
    }
    if (input.action === "reveal" || input.action === "rate") {
      const cardId = studyText(input.cardId, "cardId");
      if (input.action === "reveal") return Response.json(learning.reveal(scope, cardId, revision));
      const rating = input.rating;
      if (rating !== "again" && rating !== "hard" && rating !== "good" && rating !== "easy") throw new Error("Invalid review rating");
      return Response.json(learning.rate(scope, cardId, revision, rating, (prior, now) => scheduleStudyReview(prior, rating, now)));
    }
    throw new Error("Unknown learning action");
  } catch (error) {
    return studyApiError(error);
  }
}
