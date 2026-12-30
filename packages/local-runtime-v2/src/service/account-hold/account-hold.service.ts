import type {
  LocalRuntimeAccountHold,
  LocalRuntimeAuthContext,
} from '../../infra/config/auth-context.js';
import { logger } from '../../infra/logging/logger.js';
import {
  ACCOUNT_HOLD_CONFIRMATION_TTL_MS,
  ACCOUNT_HOLD_QUERY_TIMEOUT_MS,
  accountHoldOf,
  type AccountHoldChange,
  type AccountHoldListener,
  type AccountHoldSender,
  type AccountHoldServiceOptions,
  type AccountHoldStatusAnswer,
  type AccountHoldWindow,
} from './contracts.js';
import { readAccountHoldFromResponseBody } from './response-body.js';

/** 一次在途查询。token 用来在身份切换后认出自己那一次。 */
interface InFlightQuery {
  readonly token: number;
  readonly promise: Promise<void>;
}

/** 按 `turnId` 登记的发送者只保留最近这么多条，按插入顺序淘汰。 */
const MAX_TRACKED_TURN_SENDERS = 512;

/** 一份按登录身份存的确认结果。只在内存里，不落盘。 */
interface AccountHoldRecord {
  readonly onHold: boolean;
  readonly startAt: number | undefined;
  /** `on_hold` 记录的失效时间；`normal` 记录没有。 */
  readonly endAt: number | undefined;
  readonly confirmedAtMs: number;
  /** 这份答案确认之后，有一次复查失败了。下一次写入新记录时自然清掉。 */
  readonly recheckFailed: boolean;
}

/**
 * 本地的封控状态。
 *
 * 状态只有服务端说了算：标记只在服务端 60 秒内确认过封控时才有，本地确认不了就照常发请求，
 * 由云端拒绝。两个来源：主动查询状态接口，被动得知平台请求被 40321 拒绝。
 *
 * 读永远同步、不等网络，未封控的用户不会因为这个服务多等任何请求。只有「有封控答案且超过
 * 60 秒没确认」这一种情况要先查一次，超时 3 秒，查不到就不带标记。
 *
 * 状态按登录身份存，登出或切换账号后清空。封控的用户每分钟最多查一次状态接口。
 */
export class AccountHoldService {
  private readonly authContextGetter: () => LocalRuntimeAuthContext | undefined;
  private readonly queryStatus: AccountHoldServiceOptions['queryStatus'];
  private readonly now: () => number;
  private readonly confirmationTtlMs: number;
  private readonly queryTimeoutMs: number;
  private readonly records = new Map<string, AccountHoldRecord>();
  private readonly nextQueryAtMs = new Map<string, number>();
  private readonly askedLoginEpoch = new Map<string, string | undefined>();
  private readonly inFlight = new Map<string, InFlightQuery>();
  private readonly sendersByTurnId = new Map<string, AccountHoldSender>();
  private nextQueryToken = 0;
  private readonly listeners = new Set<AccountHoldListener>();
  private currentUserKey: string | undefined;
  private notifiedUserKey: string | undefined;
  private notifiedHold: LocalRuntimeAccountHold | undefined;
  private notified = false;

  constructor(options: AccountHoldServiceOptions) {
    this.authContextGetter = options.authContextGetter;
    this.queryStatus = options.queryStatus;
    this.now = options.now ?? Date.now;
    this.confirmationTtlMs = options.confirmationTtlMs ?? ACCOUNT_HOLD_CONFIRMATION_TTL_MS;
    this.queryTimeoutMs = options.queryTimeoutMs ?? ACCOUNT_HOLD_QUERY_TIMEOUT_MS;
  }

  /**
   * 叠加了封控标记的登录态，运行时取登录态的唯一入口。
   *
   * 没有封控时原样返回宿主给的对象，不分配新对象；认不出登录身份或已登出时返回宿主给的值。
   * 顺带完成三件事：登出或切换账号时清空上一份状态、新登录在后台查一次、标记过期时通知订阅者。
   */
  authContext(): LocalRuntimeAuthContext | undefined {
    const auth = this.authContextGetter();
    const userKey = this.syncLogin(auth);
    if (userKey === undefined) return auth;
    const record = this.records.get(userKey);
    const hold = effectiveHoldOf(record, this.now(), this.confirmationTtlMs);
    this.publishIfChanged(userKey);
    // 这个入口等不了状态接口：答案超过 60 秒就先不带标记，在后台查一次，
    // 结果给后面的请求用。要等复查结果的判断点走 resolveHold。
    if (
      hold === undefined &&
      record?.onHold === true &&
      this.isStale(record) &&
      holdOfRecord(record, this.now()) !== undefined
    ) {
      this.startQueryIfDue(userKey);
    }
    return hold === undefined ? auth : { ...auth, accountHold: hold };
  }

  /**
   * 同步读内存里的封控，给等不了状态接口的判断点用（Agent bash 的环境策略）。
   *
   * 规则和别处不同：内存里有标记且没过结束时间就算；距上次确认超过 60 秒时在后台触发一次复查，
   * 结果给下一条命令用，这一次仍然按内存里的标记答。
   */
  currentHold(): LocalRuntimeAccountHold | undefined {
    const userKey = this.syncLogin(this.authContextGetter());
    if (userKey === undefined) return undefined;
    const record = this.records.get(userKey);
    const hold = this.heldNow(userKey);
    this.publishIfChanged(userKey);
    // 后台复查照常按每分钟最多一次继续：替身因复查失败撤掉后，状态接口恢复时仍要重新拿到答案。
    // 触发条件仍是「内存里的封控没过结束时间且答案已过期」，和今天一致。
    if (this.isStale(record) && holdOfRecord(record, this.now()) !== undefined) {
      this.startQueryIfDue(userKey);
    }
    return hold;
  }

  /**
   * 可以等一次复查的判断点用这个。
   *
   * 没有答案、答案还新鲜、答案是未封控，或这一分钟已经查过一次，都直接答，不发请求。
   * 只有「有封控答案且超过 60 秒没确认」会先查一次状态接口，超时 3 秒：
   * 查到封控就带标记，查到未封控、查不到或失败都不带。
   */
  async resolveHold(): Promise<LocalRuntimeAccountHold | undefined> {
    const userKey = this.syncLogin(this.authContextGetter());
    if (userKey === undefined) return undefined;
    const record = this.records.get(userKey);
    if (record?.onHold !== true || !this.isStale(record)) {
      this.publishIfChanged(userKey);
      return effectiveHoldOf(record, this.now(), this.confirmationTtlMs);
    }
    // 「正在查」和「这一分钟已经查过」是两回事：在途的那次复查要等它，
    // 后面的 query() 本来就共享同一个 Promise；只有配额被占满又没有在途查询时，
    // 才是没有新的确认，按查不到处理，不带标记，由云端拒绝。
    if (!this.canQuery(userKey) && !this.inFlight.has(userKey)) {
      this.publishIfChanged(userKey);
      return undefined;
    }
    const confirmedAtMs = record.confirmedAtMs;
    await this.query(userKey);
    if (this.currentUserKey !== userKey) return undefined;
    this.publishIfChanged(userKey);
    // 复查没有带来新的确认（失败、超时或没有答案）就按查不到处理，不带标记。
    if (this.records.get(userKey)?.confirmedAtMs === confirmedAtMs) return undefined;
    return effectiveHoldOf(this.records.get(userKey), this.now(), this.confirmationTtlMs);
  }

  /** 主动查一次状态接口，不受每分钟一次的节流影响。并发调用共享同一次请求。 */
  refresh(): Promise<void> {
    const userKey = this.syncLogin(this.authContextGetter());
    if (userKey === undefined) return Promise.resolve();
    this.nextQueryAtMs.delete(userKey);
    return this.query(userKey);
  }

  /**
   * 被动得知：某个平台请求刚被服务端以 40321 拒绝。
   * 这算一次确认，带上起止时间后本地立即生效。
   *
   * `sender` 是发那个请求时的登录身份。切换账号后在途请求的拒绝会迟到，对不上就丢弃，
   * 免得把上一个账号的封控记到现在登录的账号上。不带 `sender` 时行为和以前一样。
   */
  reportPassiveHold(window: AccountHoldWindow, sender?: AccountHoldSender): void {
    const userKey = this.syncLogin(this.authContextGetter());
    if (userKey === undefined) return;
    if (!this.senderIsCurrent(sender)) {
      // 本地 logger 只有 info/warn/error，这里用最低的一级。
      logger.info({}, 'account hold passive report discarded: sender is not the current login');
      return;
    }
    this.store(userKey, { onHold: true, ...window });
  }

  /**
   * 从任意平台响应包体里被动得知。认不出封控返回 `false`，调用方照常处理这次响应。
   * 给模型代理、网关客户端和插件云端通道用。
   */
  reportFromResponseBody(body: unknown, sender?: AccountHoldSender): boolean {
    const window = readAccountHoldFromResponseBody(body);
    if (window === undefined) return false;
    this.reportPassiveHold(window, sender);
    return true;
  }

  /**
   * 登记一次模型解析的发送者身份。
   *
   * 模型代理的失败钩子里只有 `turnId`，没有身份；托管模型解析时把当时的登录态按 `turnId`
   * 记下来，钩子再按 `turnId` 查回去。切换账号不清空：A 的回合可能在切换后才发出下一次请求。
   */
  registerTurnSender(turnId: string, sender: AccountHoldSender): void {
    if (!turnId) return;
    this.sendersByTurnId.delete(turnId);
    this.sendersByTurnId.set(turnId, sender);
    while (this.sendersByTurnId.size > MAX_TRACKED_TURN_SENDERS) {
      const oldest = this.sendersByTurnId.keys().next().value;
      if (oldest === undefined) break;
      this.sendersByTurnId.delete(oldest);
    }
  }

  /** 查不到返回 `undefined`，调用方按不带 sender 上报，行为和今天一样。 */
  senderForTurn(turnId: string | undefined): AccountHoldSender | undefined {
    return turnId ? this.sendersByTurnId.get(turnId) : undefined;
  }

  /**
   * 订阅封控状态变化。只给插件侧用，不走 `notifyAuthContextChanged`。
   *
   * 订阅方可能晚于第一次发布：PluginSystem 在 `initializeOnce` 里先
   * `await localDirectoryWatcher.start()`，之后才 `accountHoldGate.attach()`，而启动时那次
   * 状态查询是异步的，结果完全可能先回来。那次发布一个监听器都没有，只靠后续的
   * 变化通知，订阅方就永远不知道「订阅之前这个账号已经被封控了」。
   *
   * 所以这里把最近一次发布的 `{ userKey, hold }` 同步补发给新监听器：只发给它自己，
   * 不广播给已有监听器，也不改写 `notified*`。从没发布过（`notified` 为假）时不补发，
   * 免得给「还没问过状态接口」的订阅方一个凭空的无封控通知。
   */
  subscribe(listener: AccountHoldListener): () => void {
    this.listeners.add(listener);
    if (this.notified) {
      try {
        listener({ userKey: this.notifiedUserKey, hold: this.notifiedHold });
      } catch (error) {
        logger.warn(
          { error_name: error instanceof Error ? error.name : 'unknown' },
          'account hold listener failed',
        );
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 认出现在登录的是谁；认不出就不带标记。状态按这个身份存。 */
  private syncLogin(auth: LocalRuntimeAuthContext | undefined): string | undefined {
    const userKey = accountHoldUserKey(auth);
    if (userKey === this.currentUserKey) {
      if (userKey !== undefined) this.askOnNewLogin(userKey, auth?.loginEpoch);
      return userKey;
    }
    // 登出或切换账号：上一份状态不属于现在这个身份，全部清空。
    const previousUserKey = this.currentUserKey;
    this.currentUserKey = userKey;
    this.records.clear();
    this.nextQueryAtMs.clear();
    this.askedLoginEpoch.clear();
    this.inFlight.clear();
    if (previousUserKey !== undefined) this.publish(userKey);
    if (userKey !== undefined) this.askOnNewLogin(userKey, auth?.loginEpoch);
    return userKey;
  }

  /** 运行时启动后的第一次读、登录后、切换账号后，各在后台查一次。Token 刷新不重复查。 */
  private askOnNewLogin(userKey: string, loginEpoch: string | undefined): void {
    if (this.askedLoginEpoch.has(userKey) && this.askedLoginEpoch.get(userKey) === loginEpoch) {
      return;
    }
    this.askedLoginEpoch.set(userKey, loginEpoch);
    this.nextQueryAtMs.delete(userKey);
    this.startQuery(userKey);
  }

  /**
   * `currentHold()` 的判断：内存里有封控且没过结束时间就算数，不管确认了多久。
   *
   * 复查失败时这里放行（替身撤掉、插件门控放开，由服务端拒绝），但订阅者收到的通知走
   * {@link notifiedHoldOf}，不会因此收到假解封。
   */
  private heldNow(userKey: string): LocalRuntimeAccountHold | undefined {
    const record = this.records.get(userKey);
    const hold = holdOfRecord(record, this.now());
    if (hold === undefined) return undefined;
    // 状态接口答不出来时本地确认不了封控：答案过期、之后又有一次复查失败，就撤掉替身、
    // 放开插件门控，由服务端拒绝。下一次复查答「封控」时重新挡住。
    if (record?.recheckFailed === true && this.isStale(record)) return undefined;
    return hold;
  }

  /**
   * 记下「这份答案确认之后有一次复查失败」。
   *
   * 发起时间不晚于确认时间的失败属于更早的一次在途查询，不算。身份已经切换时不动：
   * 那份记录已经不属于现在这个身份。
   */
  private markRecheckFailed(userKey: string, startedAtMs: number): void {
    const record = this.records.get(userKey);
    if (record === undefined || record.recheckFailed) return;
    if (startedAtMs <= record.confirmedAtMs) return;
    this.records.set(userKey, { ...record, recheckFailed: true });
  }

  /**
   * 这次上报的发送者是不是现在登录的身份。
   *
   * 带 `realUserID` 时和当前身份的 userKey 比；只有 `accessToken` 时和当前登录态的 token 比
   * （同一个账号刷新过 token 也会对不上，这时丢掉这一次上报，由服务端下次再拒，方向是安全的）。
   * 不带 `sender`、或者两个字段都没有时按老行为放行。
   */
  private senderIsCurrent(sender: AccountHoldSender | undefined): boolean {
    if (sender === undefined) return true;
    const auth = this.authContextGetter();
    const realUserID = sender.realUserID?.trim();
    if (realUserID) return accountHoldUserKey(auth) === realUserID;
    const accessToken = sender.accessToken?.trim();
    if (accessToken) return auth?.accessToken?.trim() === accessToken;
    return true;
  }

  private isStale(record: AccountHoldRecord | undefined): boolean {
    if (record === undefined) return false;
    return this.now() - record.confirmedAtMs > this.confirmationTtlMs;
  }

  private canQuery(userKey: string): boolean {
    return (this.nextQueryAtMs.get(userKey) ?? 0) <= this.now();
  }

  /** 后台查一次，不挡调用方；这一分钟已经查过就不查。 */
  private startQueryIfDue(userKey: string): void {
    if (!this.canQuery(userKey)) return;
    this.startQuery(userKey);
  }

  /**
   * 发一次后台查询。查询自己吞掉所有失败；在途 Promise 登记在 inFlight 上，
   * 所以这里没有浮动 Promise，重复调用也共享同一次请求。
   */
  private startQuery(userKey: string): void {
    if (this.inFlight.has(userKey)) return;
    const token = (this.nextQueryToken += 1);
    // 成功和失败都占满这一分钟：封控的用户每分钟最多查一次状态接口。
    this.nextQueryAtMs.set(userKey, this.now() + this.confirmationTtlMs);
    this.inFlight.set(userKey, { token, promise: this.runQuery(userKey, token) });
  }

  /** 可以等的那一次查询；并发调用共享同一次请求。 */
  private query(userKey: string): Promise<void> {
    const running = this.inFlight.get(userKey);
    if (running) return running.promise;
    const token = (this.nextQueryToken += 1);
    this.nextQueryAtMs.set(userKey, this.now() + this.confirmationTtlMs);
    const promise = this.runQuery(userKey, token);
    this.inFlight.set(userKey, { token, promise });
    return promise;
  }

  private async runQuery(userKey: string, token: number): Promise<void> {
    const controller = new AbortController();
    // 发起时间用来判断这次失败是不是发生在当前这份答案确认之后。
    const startedAtMs = this.now();
    try {
      const answer = await withDeadline(
        this.queryStatus(controller.signal),
        this.queryTimeoutMs,
        () => controller.abort(),
      );
      // 请求在途时身份可能已经变了；这份答案属于别人。
      if (this.currentUserKey !== userKey) return;
      // 没有答案和抛错一样算一次复查失败。
      if (answer === undefined) {
        this.markRecheckFailed(userKey, startedAtMs);
        return;
      }
      this.store(userKey, answer);
    } catch (error) {
      // 404、报错、超时都是没有答案：保留上一份，等它过期后按未封控放行。
      if (this.currentUserKey === userKey) this.markRecheckFailed(userKey, startedAtMs);
      logger.warn(
        { error_name: error instanceof Error ? error.name : 'unknown' },
        'account hold status query failed, keeping the last answer',
      );
    } finally {
      // 身份切换后同一个 key 上可能已经换了新查询，只清掉自己那一次。
      if (this.inFlight.get(userKey)?.token === token) this.inFlight.delete(userKey);
    }
  }

  private store(userKey: string, answer: AccountHoldStatusAnswer): void {
    const confirmedAtMs = this.now();
    this.records.set(userKey, {
      onHold: answer.onHold,
      startAt: answer.startAt,
      // 永久封禁服务端不带结束时间：原样留空，由 holdOfRecord 当作未到期；
      // 只有等不了状态接口的判断点（effectiveHoldOf）才按一次确认的有效期给标记。
      endAt: answer.onHold ? answer.endAt : undefined,
      confirmedAtMs,
      recheckFailed: false,
    });
    this.publishIfChanged(userKey);
  }

  /**
   * 通知订阅者的封控状态：只看内存记录是否仍在封控期，不看复查有没有失败。
   *
   * 复查瞬时失败时 `currentHold()` 仍然放行（fail-open，由服务端拒绝），但不能向插件门控发
   * 假解封事件清空 `heldUserKey`，否则之后联网查出真正解封时，补对账会被吞掉。
   */
  private notifiedHoldOf(userKey: string): LocalRuntimeAccountHold | undefined {
    return holdOfRecord(this.records.get(userKey), this.now());
  }

  private publishIfChanged(userKey: string): void {
    const hold = this.notifiedHoldOf(userKey);
    if (this.notified && userKey === this.notifiedUserKey && sameHold(hold, this.notifiedHold)) {
      return;
    }
    this.publish(userKey, hold);
  }

  private publish(userKey: string | undefined, hold?: LocalRuntimeAccountHold): void {
    const next = hold ?? (userKey === undefined ? undefined : this.notifiedHoldOf(userKey));
    this.notified = true;
    this.notifiedUserKey = userKey;
    this.notifiedHold = next;
    if (this.listeners.size === 0) return;
    const change: AccountHoldChange = { userKey, hold: next };
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        logger.warn(
          { error_name: error instanceof Error ? error.name : 'unknown' },
          'account hold listener failed',
        );
      }
    }
  }
}

/**
 * 「等得了一次复查」的判断点用这个：宿主上有封控服务时走 {@link AccountHoldService.resolveHold}，
 * 标记过期会先查一次状态接口；没有服务时退回同步读登录态上的标记，行为和今天一样。
 *
 * 确认不了就不带标记，由云端拒绝。
 */
export async function resolveAccountOnHold(input: {
  readonly accountHold?: AccountHoldService;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
}): Promise<boolean> {
  if (input.accountHold) return (await input.accountHold.resolveHold()) !== undefined;
  return accountHoldOf(input.authContextGetter?.()) !== undefined;
}

/** 认不出登录身份时不带标记：一份共享的状态会让一个账号继承另一个账号的答案。 */
function accountHoldUserKey(auth: LocalRuntimeAuthContext | undefined): string | undefined {
  if (!auth || auth.authState === 'logged_out') return undefined;
  if (!auth.accessToken?.trim()) return undefined;
  return auth.realUserID?.trim() || undefined;
}

/** 内存里的封控，没过结束时间就算数，不管确认了多久。等不了状态接口的判断点用。 */
function holdOfRecord(
  record: AccountHoldRecord | undefined,
  nowMs: number,
): LocalRuntimeAccountHold | undefined {
  if (record === undefined || !record.onHold) return undefined;
  // 永久封禁没有结束时间：记录还在就算封控中，不能按确认有效期到期。
  // 否则每 60 秒会先发一次假解封通知，触发插件门控的强制全量对账。
  if (record.endAt === undefined) {
    return { endAt: Number.MAX_SAFE_INTEGER, permanent: true };
  }
  return record.endAt > nowMs ? { endAt: record.endAt } : undefined;
}

/** 标记只在服务端 60 秒内确认过封控时才有：过期的确认不算答案。 */
function effectiveHoldOf(
  record: AccountHoldRecord | undefined,
  nowMs: number,
  confirmationTtlMs: number,
): LocalRuntimeAccountHold | undefined {
  if (record !== undefined && nowMs - record.confirmedAtMs > confirmationTtlMs) return undefined;
  if (record?.onHold === true && record.endAt === undefined) {
    // 永久封禁没有结束时间：给等不了状态接口的判断点一个只活一次确认有效期的标记，
    // 带 `permanent` 让文案知道这个时间不是真的结束时间。
    return { endAt: record.confirmedAtMs + confirmationTtlMs, permanent: true };
  }
  return holdOfRecord(record, nowMs);
}

function sameHold(
  left: LocalRuntimeAccountHold | undefined,
  right: LocalRuntimeAccountHold | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.endAt === right.endAt && Boolean(left.permanent) === Boolean(right.permanent);
}

/** 给一次查询兜一个上限：注入的查询实现不守信号时也不会把调用方挂住。 */
async function withDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new Error(`account hold status query exceeded ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
