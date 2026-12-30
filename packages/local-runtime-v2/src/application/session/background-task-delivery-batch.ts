import type { BackgroundTask } from '@mavis/background-task/local';
import { buildBackgroundTaskDeliveryInput } from './background-task-conversation-delivery.js';

const MAX_TASKS_PER_DELIVERY_BATCH = 32;
const MAX_DELIVERY_INPUT_BYTES = 8 * 1_024;
const MAX_DESCRIPTION_BYTES = 256;
const MAX_GENERATED_TURN_ID = `turn_task_delivery_${'0'.repeat(32)}`;

// 内部通知预算，不代表任意模型的剩余上下文保证；正常 Task ID 为 bg_ + UUID（39 字节）。
// 只缩短通知预览，完整描述与结果仍保存在 Task 中。
export function createDeliveryTaskPreview(task: BackgroundTask): BackgroundTask {
  const preview: BackgroundTask = {
    taskId: task.taskId,
    ownerSessionId: task.ownerSessionId,
    kind: task.kind,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
    // Keep only the short turn-origin ids needed to attribute the wake Turn to the
    // original round; other metadata stays out of the notification budget.
    ...originTurnMetadata(task.metadata),
    ...(task.description
      ? { description: truncateUtf8(task.description, MAX_DESCRIPTION_BYTES) }
      : {}),
  };
  if (deliveryInputBytes([preview]) <= MAX_DELIVERY_INPUT_BYTES) return preview;
  delete preview.description;
  if (deliveryInputBytes([preview]) <= MAX_DELIVERY_INPUT_BYTES) return preview;
  // 不截断 opaque Task/Session 身份，也不发送超限的单条通知。
  throw new RangeError(
    `Background task notice identity exceeds ${MAX_DELIVERY_INPUT_BYTES} bytes (task ID: ${Buffer.byteLength(task.taskId, 'utf8')} bytes)`,
  );
}

/** 按 FIFO 取下一批，再冻结成员；每批同时满足任务数量与序列化字节预算。 */
export function selectDeliveryBatch(
  pending: ReadonlyMap<string, BackgroundTask>,
): readonly BackgroundTask[] {
  const selected: BackgroundTask[] = [];
  for (const task of pending.values()) {
    if (selected.length >= MAX_TASKS_PER_DELIVERY_BATCH) break;
    if (deliveryInputBytes([...selected, task]) > MAX_DELIVERY_INPUT_BYTES) break;
    selected.push(task);
  }
  return selected.sort((left, right) => {
    if (left.taskId === right.taskId) return 0;
    return left.taskId < right.taskId ? -1 : 1;
  });
}

function originTurnMetadata(
  metadata: BackgroundTask['metadata'],
): Pick<BackgroundTask, 'metadata'> | Record<string, never> {
  if (!metadata) return {};
  const continued = metadata['continuedFromTurnId'];
  const parent = metadata['parentTurnId'];
  const kept: Record<string, string> = {};
  if (typeof continued === 'string' && continued.length > 0) kept['continuedFromTurnId'] = continued;
  if (typeof parent === 'string' && parent.length > 0) kept['parentTurnId'] = parent;
  return Object.keys(kept).length > 0 ? { metadata: kept } : {};
}

function deliveryInputBytes(tasks: readonly BackgroundTask[]): number {
  const ownerSessionId = tasks[0]?.ownerSessionId ?? '';
  const input = buildBackgroundTaskDeliveryInput({
    ownerSessionId,
    tasks,
    batchTaskIds: tasks.map((task) => task.taskId),
    observedTerminalCount: Number.MAX_SAFE_INTEGER,
    requestedTurnId: MAX_GENERATED_TURN_ID,
  });
  return Buffer.byteLength(JSON.stringify(input), 'utf8');
}

function truncateUtf8(value: string, maxBytes: number): string {
  const characters: string[] = [];
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) {
      while (bytes > maxBytes - 3) bytes -= Buffer.byteLength(characters.pop() ?? '', 'utf8');
      return `${characters.join('')}…`;
    }
    characters.push(character);
    bytes += size;
  }
  return characters.join('');
}
