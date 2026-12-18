/*
  task-311-status — fold the live SF311 status of filed tickets onto task
  cards. Shared by the home hub and the reports day view: both fetch one
  `get311RequestDetails` batch for the tasks with a submitted ticket and
  stamp the result onto each card before rendering.
*/
import { submitted311Ticket } from "./home-tasks.js";

/**
 * @typedef {{ status: string, statusDetail: string, responseOverdue: boolean, updatedAt: string, closedReason?: string, requestNumber?: string, stale?: boolean, refreshedAt?:string }} Ticket311State
 */

/**
 * The `{ taskId, srNum }` pairs to ask SF311 about.
 * @param {Record<string, any>[]} tasks
 */
export function submitted311Requests(tasks) {
  return tasks.flatMap((task) => {
    const ticket = submitted311Ticket(task);
    return task?.taskId && ticket?.srNum
      ? [{ taskId: task.taskId, srNum: ticket.srNum }]
      : [];
  });
}

/**
 * Index a `get311RequestDetails` response by task id.
 * @param {{ requests?: Array<{ taskId?: string, request?: Record<string, any> }> } | null | undefined} response
 * @returns {Map<string, Ticket311State>}
 */
export function map311StatusResponse(response) {
  return new Map(
    (response?.requests || []).flatMap(({ taskId, request }) =>
      taskId && request?.status
        ? [
            [
              taskId,
              {
                status: request.status,
                ...(request.requestNumber
                  ? { requestNumber: request.requestNumber }
                  : {}),
                ...(request.stale ? { stale: true } : {}),
                ...(request.refreshedAt
                  ? { refreshedAt: request.refreshedAt }
                  : {}),
                ...(request.closedReason
                  ? { closedReason: String(request.closedReason) }
                  : {}),
                statusDetail: request.statusDetail || "",
                responseOverdue: Boolean(request.responseOverdue),
                updatedAt: request.relevantDate || request.submittedAt || "",
              },
            ],
          ]
        : [],
    ),
  );
}

/**
 * The task with its card-facing ticket fields set from the live status.
 * Tasks without a submitted ticket are returned as-is.
 * @param {Record<string, any>} task
 * @param {Map<string, Ticket311State>} statusByTaskId
 */
export function taskWith311Status(task, statusByTaskId) {
  const ticket = submitted311Ticket(task);
  if (!ticket) return task;
  const candidate = statusByTaskId.get(task.taskId);
  const state =
    candidate?.requestNumber && candidate.requestNumber !== ticket.srNum
      ? undefined
      : candidate;
  return {
    ...task,
    ticketStatusStale: Boolean(state?.stale),
    ticketStatus: state?.status || "",
    ticketClosedReason: state?.closedReason || "",
    ticketStatusDetail: state?.statusDetail || "",
    ticketResponseOverdue: Boolean(state?.responseOverdue),
    ticketUpdatedAt: state?.updatedAt || task.createdAt || "",
  };
}

/**
 * Preserve only the same ticket on failed refresh. A successful empty
 * lookup and a different ticket must both clear the old state.
 * @param {Map<string, Ticket311State>} previous
 * @param {Awaited<ReturnType<typeof import("../services/api.js").get311RequestDetails>>} response
 */
export function merge311Statuses(previous, response) {
  const next = map311StatusResponse(response);
  for (const { taskId, srNum } of response.unavailable || []) {
    const old = previous.get(taskId);
    if (!next.has(taskId) && old?.requestNumber === srNum)
      next.set(taskId, { ...old, stale: true });
  }
  return next;
}
