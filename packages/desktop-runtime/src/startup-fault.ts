/**
 * 桌面首启故障分类（S3-APP-01 验收 ④：「端口被占 / 初始化超时 / 磁盘不足」三类
 * **各有明确文案与可恢复路径**）。
 *
 * 纯函数：输入是 `supervisor` 实际抛出的错误形状，不读环境、不猜动机。
 * 匹配依据是报错里的**行为特征字符串**（`supervisor` 的原文案与 `ENOSPC`/`ETIMEDOUT` 错误码），
 * 新增抛错点时必须同步这里的用例，否则该故障会落到 `unknown` 而丢掉恢复路径。
 */

export type FaultKind =
  | 'port_exhausted'
  | 'disk_full'
  | 'init_timeout'
  // 附着外部实例（ADR-21 改向）独有的五类：可恢复路径互不相同，合成一条等于让作者自己猜。
  | 'db_target'
  | 'db_binary'
  | 'db_connect'
  | 'db_no_db'
  | 'db_mismatch'
  | 'db_extension'
  | 'unknown';

export interface StartupFault {
  /** 面向作者的文案（一句）。 */
  readonly title: string;
  /** 原始报错（含子进程 stderr 尾部），只用于诊断展示。 */
  readonly detail: string;
  /** 可恢复路径：作者照着做就能重试成功。 */
  readonly recovery: string;
  readonly kind: FaultKind;
  readonly retryable: boolean;
}

/**
 * 首次 initdb 的空间下限（拍板假设，文档未给数）：本机实测 initdb 产出的集群约 50 MB，
 * 取 512 MB 留出「首批 WAL + Redis AOF + 第一次备份」的余量；低于该值时不等 initdb 跑坏
 * 半套数据目录，直接以磁盘故障拒绝启动。
 */
export const FIRST_LAUNCH_MIN_FREE_BYTES = 512 * 1024 * 1024;

const DISK_MARKERS = ['ENOSPC', 'No space left', 'not enough space', '磁盘空间不足'] as const;
const TIMEOUT_MARKERS = ['超时', '未就绪', 'timed out', 'ETIMEDOUT'] as const;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

export function classifyStartupError(error: unknown): StartupFault {
  const detail = messageOf(error);
  const code = codeOf(error);
  const lower = detail.toLowerCase();

  // 磁盘优先于超时：initdb 被磁盘写满打断时，报错同时含子进程失败与 ENOSPC 特征。
  if (code === 'ENOSPC' || DISK_MARKERS.some((marker) => lower.includes(marker.toLowerCase()))) {
    return {
      kind: 'disk_full',
      title: `数据目录所在磁盘空间不足（首次初始化至少需要 ${String(Math.round(FIRST_LAUNCH_MIN_FREE_BYTES / 1048576))} MB）`,
      detail,
      recovery: '清理该盘空间，或在设置里把数据目录换到剩余空间充足的盘，然后点「重试启动」。',
      retryable: true,
    };
  }

  // 附着外部实例的故障按 `external-pg` 抛出的 code 分流（错误码是抛错点显式带的，
  // 不是从文案里猜的）；「连不上」的报错里常带 timeout 字样，必须排在下面的超时分类之前。
  // 参数本身就没填对：还没发起连接，谈不上「服务挂了」。
  if (code === 'E_PG_TARGET') {
    return {
      kind: 'db_target',
      title: '数据库连接参数填得不对',
      detail,
      recovery:
        '检查设置里的主机、端口、用户名与库名：端口要在 1–65535 之间，各项都不能留空或以 - 开头。' +
        '改好后点「重试启动」。',
      retryable: true,
    };
  }
  // 随包二进制本身跑不起来（缺依赖 DLL）：这既不是网络也不是凭证，
  // 混进「连不上」会把人引去查密码和防火墙，而实际要修的是包。
  if (code === 'E_PG_NO_BINARY') {
    return {
      kind: 'db_binary',
      title: '本应用自带的数据库命令行工具跑不起来',
      detail,
      recovery:
        '这是安装包缺运行库，不是你的数据库或密码问题：重新出一次便携版（`pnpm desktop:portable`）即可补齐；' +
        '或在设置里改回「随包数据库」再试。改完点「重试启动」。',
      retryable: true,
    };
  }
  if (code === 'E_PG_UNREACHABLE' || code === 'E_PG_AUTH' || code === 'E_PG_CONNECT') {
    return {
      kind: 'db_connect',
      title: '连不上你指定的 PostgreSQL',
      detail,
      recovery:
        '确认该实例正在运行且端口正确（默认 5432），并在设置里重填用户名与密码；' +
        '不想维护两套库时也可以改回「随包数据库」，由本应用自己起一个实例。',
      retryable: true,
    };
  }
  if (code === 'E_PG_NO_DB') {
    return {
      kind: 'db_no_db',
      title: '那个实例上没有这本书库',
      detail,
      recovery:
        '在设置里改成正确的库名，或先建库（仓库内 `pnpm db:init`）；' +
        '想让本应用自己建一套库就改回「随包数据库」。',
      retryable: true,
    };
  }
  if (code === 'E_PG_MISMATCH') {
    return {
      kind: 'db_mismatch',
      title: '连到的库和设置里写的不是同一个',
      detail,
      recovery: '检查设置里的库名与连接地址——很可能连到了另一份同名库。确认后再点「重试启动」。',
      retryable: true,
    };
  }
  if (code === 'E_PG_EXTENSION') {
    return {
      kind: 'db_extension',
      title: '那个实例缺向量检索需要的扩展',
      detail,
      recovery:
        '在该实例上安装 pgvector（以及 pg_trgm、pgcrypto）后重试；' +
        '或者改回「随包数据库」——随包那份已经带了这三个扩展。',
      retryable: true,
    };
  }

  if (detail.includes('端口阶梯耗尽') || code === 'EADDRINUSE') {
    return {
      kind: 'port_exhausted',
      title: '本机可用端口已全部被占用',
      detail,
      recovery: '关闭占用数据库/缓存端口的程序（例如另一份 PostgreSQL 或 Redis），然后点「重试启动」。',
      retryable: true,
    };
  }

  if (TIMEOUT_MARKERS.some((marker) => detail.includes(marker)) || code === 'ETIMEDOUT') {
    return {
      kind: 'init_timeout',
      title: '数据库或缓存在规定时间内没有启动完成',
      detail,
      recovery: '先点「重试启动」；若反复超时，请查看数据目录 logs/postgres.log，并确认杀毒软件没有拦截随包程序。',
      retryable: true,
    };
  }

  return {
    kind: 'unknown',
    title: '本地服务启动失败',
    detail,
    recovery: '点「重试启动」；仍失败就看失败页最下面给出的 desktop.log 路径（壳自己的日志，含本次分类与原始报错）。',
    retryable: true,
  };
}

/** 由可用字节数判定首启空间是否够用（`statfs` 的取值交给调用方注入，便于确定性测试）。 */
export function assertFreeSpaceForInit(input: {
  dir: string;
  freeBytes: number;
  requiredBytes?: number;
}): void {
  const required = input.requiredBytes ?? FIRST_LAUNCH_MIN_FREE_BYTES;
  if (input.freeBytes >= required) return;
  const error = new Error(
    `磁盘空间不足：${input.dir} 所在盘仅剩 ${String(Math.round(input.freeBytes / 1048576))} MB，首次初始化至少需要 ${String(Math.round(required / 1048576))} MB`,
  ) as Error & { code: string };
  error.code = 'ENOSPC';
  throw error;
}

/** `fs.statfs` 的可用字节换算：`bavail`（受非特权进程限制的可用块数）× `bsize`（块字节数）。 */
export function freeBytesFromStatfs(stats: { bsize: number | bigint; bavail: number | bigint }): number {
  return Number(stats.bavail) * Number(stats.bsize);
}
