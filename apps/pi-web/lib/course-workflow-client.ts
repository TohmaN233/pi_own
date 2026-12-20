import { courseWorkspaceErrorMessage } from "./course-workspace-errors";

/** Always reconcile a start attempt without letting a failed read replace its original error. */
export async function startAndRefreshCourseWorkflow(start: () => Promise<unknown>, refresh: () => Promise<void>): Promise<void> {
  let startFailed = false;
  let startError: unknown;
  try { await start(); }
  catch (error) { startFailed = true; startError = error; }
  try { await refresh(); }
  catch (refreshError) {
    const reason = courseWorkspaceErrorMessage(refreshError);
    if (startFailed) throw new AggregateError([startError, refreshError], `任务启动失败：${courseWorkspaceErrorMessage(startError)}；状态刷新也失败：${reason}`);
    throw new Error(`任务启动请求已确认，但状态刷新失败：${reason}。请先查看任务记录，避免重复启动。`, { cause: refreshError });
  }
  if (startFailed) throw startError;
}
