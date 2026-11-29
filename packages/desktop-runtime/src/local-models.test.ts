/**
 * 本机向量服务发现（桌面版「启动即接上、不用填 Key」的前半段）。
 *
 * 全部离线：`runList` / `findExe` 是注入点，断言的是**分类与文案**——
 * 「没装 Ollama」「装了但没那个模型」「服务起着」是三件不同的事，
 * 给读者的恢复路径必须各不相同（这一步永不抛错，所以判错一次就少一次可恢复路径）。
 */
import { describe, expect, it } from 'vitest';
import {
  LOCAL_EMBEDDING_DEFAULTS,
  LOCAL_RERANK_DEFAULTS,
  classifyOllamaFailure,
  ensureLocalRerankService,
  ensureLocalVectorService,
  ensureLocalWriterService,
  findOllamaExecutable,
  findPythonExecutable,
  huggingFaceWeightsPath,
  localEmbeddingBaseUrl,
  localRerankBaseUrl,
  localWriterDeviceEnv,
  localWriterServerArgs,
  ollamaCandidatePaths,
  ollamaHasModel,
  parseOllamaModelNames,
  pythonCandidatePaths,
  rerankChildEnv,
} from './local-models';

const LIST_OUTPUT = `NAME  ID  SIZE  MODIFIED
qwen3-embedding:4b  df5bd2e3c74c  2.5 GB  46 hours ago
nomic-embed-text  0a708fca6bf1  554 MB  3 weeks ago
`;

/** 两个服务共用的一份「干净机器环境变量」：不含真实 PATH，避免测出依赖开发机的结果。 */
const envBase: NodeJS.ProcessEnv = {
  LOCALAPPDATA: 'C:/Users/x/AppData/Local',
  ProgramFiles: 'C:/Program Files',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\x',
  PATH: '',
};

describe('ollama.exe 的位置', () => {
  it('顺序：显式指定 → 用户级安装 → 系统级安装 → PATH，且不重复', () => {
    const paths = ollamaCandidatePaths({
      explicitExe: 'D:/tools/ollama.exe',
      localAppData: 'C:/Users/ASUS/AppData/Local',
      programFiles: 'C:/Program Files',
      pathEntries: ['C:/Program Files/PostgreSQL/16/bin', 'D:/tools'],
    });
    expect(paths[0]).toBe('D:/tools/ollama.exe');
    expect(paths[1]).toContain('Programs\\Ollama\\ollama.exe');
    expect(paths[2]).toContain('Program Files\\Ollama\\ollama.exe');
    // PATH 里的目录也参与候选（很多人只把 ollama 放进 PATH）
    expect(paths.some((p) => p.includes('D:\\tools'))).toBe(true);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('只认实际存在的文件；全都不存在返回 null（按「未安装」降级，不报错）', () => {
    const seen = new Set(['C:/Users/x/AppData/Local/Programs/Ollama/ollama.exe']);
    const exe = findOllamaExecutable(
      { explicitExe: null, localAppData: 'C:/Users/x/AppData/Local', programFiles: 'C:/Program Files', pathEntries: [] },
      (path) => seen.has(path.replace(/\\/gu, '/')) || seen.has(path),
    );
    expect(exe).toContain('Programs');
    expect(
      findOllamaExecutable({ explicitExe: null, localAppData: null, programFiles: null, pathEntries: [] }, () => false),
    ).toBeNull();
  });
});

describe('`ollama list` 输出解析', () => {
  it('取第一列、丢表头，tag 缺失按 :latest 等价', () => {
    expect(parseOllamaModelNames(LIST_OUTPUT)).toEqual(['qwen3-embedding:4b', 'nomic-embed-text']);
    expect(ollamaHasModel(['qwen3-embedding:4b'], 'qwen3-embedding:4b')).toBe(true);
    expect(ollamaHasModel(['llama3.2'], 'llama3.2')).toBe(true);
    expect(ollamaHasModel(['llama3.2:latest'], 'llama3.2')).toBe(true);
    expect(ollamaHasModel(['qwen3-embedding:0.6b'], LOCAL_EMBEDDING_DEFAULTS.model)).toBe(false);
  });

  it('地址与库内列维度同源', () => {
    expect(localEmbeddingBaseUrl()).toBe('http://127.0.0.1:11434/v1');
    expect(LOCAL_EMBEDDING_DEFAULTS.dim).toBe(2560);
    // 本机一批 32 块实测 60–120s：这个数是「不会被掐断」的下限，不是随手写的超时
    expect(LOCAL_EMBEDDING_DEFAULTS.timeoutMs).toBe(300_000);
  });
});

describe('ensureLocalVectorService 的四种结论', () => {
  it('没装 → not_installed，且文案指路 NOVEL_OLLAMA_EXE', async () => {
    const status = await ensureLocalVectorService({
      env: envBase,
      findExe: () => null,
      runList: async () => {
        throw new Error('不该被调用');
      },
    });
    expect(status.state).toBe('not_installed');
    expect(status.note).toContain('NOVEL_OLLAMA_EXE');
  });

  it('装着但没那个模型 → model_missing，给可执行命令且不代下载', async () => {
    const status = await ensureLocalVectorService({
      env: envBase,
      findExe: () => 'C:/ollama.exe',
      runList: async () => 'NAME  ID  SIZE\nnomic-embed-text  abc  554 MB\n',
    });
    expect(status.state).toBe('model_missing');
    expect(status.note).toContain('ollama pull qwen3-embedding:4b');
  });

  it('齐件 → ready，并把模型名与地址一起带出（设置页与自动补配都读这两个字段）', async () => {
    const status = await ensureLocalVectorService({
      env: envBase,
      findExe: () => 'C:/ollama.exe',
      runList: async () => LIST_OUTPUT,
    });
    expect(status.state).toBe('ready');
    expect(status.model).toBe('qwen3-embedding:4b');
    expect(status.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(status.models).toHaveLength(2);
  });

  it('CLI 抛错也只落成状态，绝不把异常冒到启动链上', async () => {
    const status = await ensureLocalVectorService({
      env: envBase,
      findExe: () => 'C:/ollama.exe',
      runList: async () => {
        throw Object.assign(new Error('connectex: cannot connect to the server'), { code: 1 });
      },
    });
    expect(status.state).toBe('failed');
    expect(status.note).toContain('起不来');
  });

  it('连不上的分类与「其它失败」分开：前者是「服务起不来」，后者才贴原文', () => {
    // 本机实测文案：OLLAMA_HOST 指到死端口时报的是 `timed out waiting for server to start`
    expect(classifyOllamaFailure(new Error('Error: timed out waiting for server to start')).note).toContain('起不来');
    expect(classifyOllamaFailure(new Error('could not connect to ollama server')).note).toContain('起不来');
    expect(classifyOllamaFailure(new Error('boom')).note).toContain('boom');
  });

  it('ollama 把错误写在 stdout 里时不能当成模型清单（否则报「缺模型」是假信息）', async () => {
    const status = await ensureLocalVectorService({
      env: envBase,
      findExe: () => 'C:/ollama.exe',
      runList: async () => 'Error: timed out waiting for server to start\n',
    });
    expect(status.state).toBe('failed');
    expect(status.note).toContain('起不来');
  });
});

describe('本机重排服务（python + 随包 rerank-server.py）', () => {
  const script = 'D:/app/resources/models/rerank-server.py';

  it('python 候选顺序：显式 → 用户级版本目录 → py.exe 启动器 → PATH', () => {
    const paths = pythonCandidatePaths({
      explicitExe: 'D:/tools/python.exe',
      localAppData: 'C:/Users/x/AppData/Local',
      windowsRoot: 'C:\\Windows',
      pathEntries: ['C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps'],
    });
    expect(paths[0]).toBe('D:/tools/python.exe');
    expect(paths.some((p) => p.includes('Programs\\Python\\Python312\\python.exe'))).toBe(true);
    // py.exe 必须排在 WindowsApps 那个「打开商店」的桩前面
    const pyIndex = paths.findIndex((p) => p.includes('py.exe'));
    const appsIndex = paths.findIndex((p) => p.includes('WindowsApps'));
    expect(pyIndex).toBeGreaterThanOrEqual(0);
    expect(appsIndex).toBeGreaterThan(pyIndex);
    expect(findPythonExecutable({ explicitExe: null, localAppData: null, windowsRoot: null, pathEntries: [] }, () => false)).toBeNull();
  });

  it('权重路径按 HF 缓存命名（models--org--name），2.2 GB 不替用户静默下载', () => {
    expect(huggingFaceWeightsPath('C:\\Users\\x', 'BAAI/bge-reranker-v2-m3')).toBe(
      'C:\\Users\\x\\.cache\\huggingface\\hub\\models--BAAI--bge-reranker-v2-m3',
    );
    expect(localRerankBaseUrl()).toBe('http://127.0.0.1:8090');
    expect(LOCAL_RERANK_DEFAULTS.timeoutMs).toBeGreaterThanOrEqual(120_000);
    // CPU 实测 50 块 ≈49s：超时留不足就会每次判超时并静默回落 RRF
    expect(LOCAL_RERANK_DEFAULTS.candidateLimit).toBe(50);
  });

  const noSleep = async (): Promise<void> => undefined;

  it('端口上已有人在跑且 /health 应答 → 复用，startedByUs=false（本应用不许停别人起的）', async () => {
    const status = await ensureLocalRerankService({
      scriptPath: script,
      env: envBase,
      tcpOpen: async () => true,
      health: async () => ({ ok: true, body: '{"ok":true}' }),
      spawnService: () => {
        throw new Error('不该起服务');
      },
    });
    expect(status.state).toBe('ready');
    expect(status.startedByUs).toBe(false);
    expect(status.note).toContain('不会停它');
  });

  it('端口有人但 /health 不应答 → failed，并贴出对方说了什么', async () => {
    const status = await ensureLocalRerankService({
      scriptPath: script,
      env: envBase,
      tcpOpen: async () => true,
      health: async () => ({ ok: false, body: '404 not found' }),
      spawnService: () => 1,
    });
    expect(status.state).toBe('failed');
    expect(status.note).toContain('404 not found');
  });

  it('缺依赖时起服务前先探一次，直接说清要装什么（不让人白等 180 秒）', async () => {
    const status = await ensureLocalRerankService({
      scriptPath: script,
      env: { ...envBase, USERPROFILE: 'C:\\Users\\x' },
      findPython: () => 'C:\\py\\python.exe',
      scriptExists: () => true,
      weightsExist: () => true,
      runChecked: async () => {
        throw new Error('ModuleNotFoundError: No module named sentence_transformers');
      },
      tcpOpen: async () => false,
      health: async () => ({ ok: false }),
      spawnService: () => 1,
    });
    expect(status.state).toBe('deps_missing');
    expect(status.note).toContain('pip install fastapi uvicorn sentence-transformers');
  });

  it('权重不在缓存 → weights_missing，给镜像下载命令', async () => {
    const status = await ensureLocalRerankService({
      scriptPath: script,
      env: { ...envBase, USERPROFILE: 'C:\\Users\\x', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' },
      findPython: () => 'C:\\py\\python.exe',
      scriptExists: () => true,
      weightsExist: () => false,
      runChecked: async () => undefined,
      tcpOpen: async () => false,
      health: async () => ({ ok: false }),
      spawnService: () => 1,
      sleep: noSleep,
    });
    expect(status.state).toBe('weights_missing');
    expect(status.note).toContain('hf-mirror.com');
  });

  it('自己起的服务 → ready 且 startedByUs=true，并带上 pid（退出时只停这一个）', async () => {
    let listens = false;
    const status = await ensureLocalRerankService({
      scriptPath: script,
      env: { ...envBase, USERPROFILE: 'C:\\Users\\x' },
      findPython: () => 'C:\\py\\python.exe',
      scriptExists: () => true,
      weightsExist: () => true,
      runChecked: async () => undefined,
      tcpOpen: async () => listens,
      health: async () => (listens ? { ok: true, body: '{"ok":true,"model":"BAAI/bge-reranker-v2-m3"}' } : { ok: false }),
      spawnService: () => {
        listens = true;
        return 4242;
      },
      sleep: noSleep,
    });
    expect(status.state).toBe('ready');
    expect(status.startedByUs).toBe(true);
    expect(status.pid).toBe(4242);
    expect(status.note).toContain('4242');
  });

  it('起了但迟迟不健康 → failed，不谎报就绪', async () => {
    const status = await ensureLocalRerankService({
      scriptPath: script,
      env: { ...envBase, USERPROFILE: 'C:\\Users\\x' },
      findPython: () => 'C:\\py\\python.exe',
      scriptExists: () => true,
      weightsExist: () => true,
      runChecked: async () => undefined,
      tcpOpen: async () => false,
      health: async () => ({ ok: false }),
      spawnService: () => 7,
      // 0 秒预算：第一轮探活不过就判失败，不必让测试真等
      readyTimeoutMs: 0,
      sleep: noSleep,
    });
    expect(status.state).toBe('failed');
    expect(status.startedByUs).toBe(true);
    expect(status.note).toContain('RRF');
  });

  it('随包脚本缺失要单独说（那是打包问题，不是用户机器的问题）', async () => {
    const status = await ensureLocalRerankService({
      scriptPath: 'D:/missing/rerank-server.py',
      env: envBase,
      findPython: () => 'C:\\py\\python.exe',
      scriptExists: () => false,
      tcpOpen: async () => false,
      health: async () => ({ ok: false }),
      spawnService: () => 1,
    });
    expect(status.state).toBe('failed');
    expect(status.note).toContain('包里缺重排脚本');
  });
});

describe('本机主笔（llama.cpp）自动拉起', () => {
  const writerEnv: NodeJS.ProcessEnv = {
    ...envBase,
    NOVEL_LLAMA_SERVER: 'D:/models/llama-vulkan/llama-server.exe',
    NOVEL_LLAMA_MODEL: 'D:/models/llm/writer.gguf',
  };
  const never = async (): Promise<boolean> => false;
  const okHealth = async (): Promise<{ ok: boolean }> => ({ ok: true });

  it('端口上已有健康服务 → 复用且绝不拉起、绝不记录 pid', async () => {
    let spawned = 0;
    const status = await ensureLocalWriterService({
      tcpOpen: async () => true,
      health: okHealth,
      spawnService: () => {
        spawned += 1;
        return 1;
      },
      env: writerEnv,
      exists: () => true,
    });
    expect(status.state).toBe('ready');
    expect(status.startedByUs).toBe(false);
    expect(status.pid).toBeNull();
    expect(spawned).toBe(0);
    expect(status.note).toContain('不是本应用起的');
  });

  it('端口有程序但 health 不应答 → failed 且不接管', async () => {
    let spawned = 0;
    const status = await ensureLocalWriterService({
      tcpOpen: async () => true,
      health: async () => ({ ok: false, body: 'not llama.cpp' }),
      spawnService: () => {
        spawned += 1;
        return 1;
      },
      env: writerEnv,
      exists: () => true,
    });
    expect(status.state).toBe('failed');
    expect(spawned).toBe(0);
    expect(status.note).toContain('not llama.cpp');
  });

  it('没设 NOVEL_LLAMA_SERVER / NOVEL_LLAMA_MODEL → not_configured，且文案说明不猜路径不下载', async () => {
    const status = await ensureLocalWriterService({
      tcpOpen: never,
      health: okHealth,
      spawnService: () => 1,
      env: envBase,
      exists: () => true,
    });
    expect(status.state).toBe('not_configured');
    expect(status.note).toContain('NOVEL_LLAMA_SERVER');
    expect(status.note).toContain('不会替你下载');
  });

  it('可执行文件或权重缺失分别报 exe_missing / model_missing', async () => {
    const noExe = await ensureLocalWriterService({
      tcpOpen: never,
      health: okHealth,
      spawnService: () => 1,
      env: writerEnv,
      exists: (p) => !p.endsWith('.exe'),
    });
    expect(noExe.state).toBe('exe_missing');
    const noModel = await ensureLocalWriterService({
      tcpOpen: never,
      health: okHealth,
      spawnService: () => 1,
      env: writerEnv,
      exists: (p) => !p.endsWith('.gguf'),
    });
    expect(noModel.state).toBe('model_missing');
  });

  it('正常拉起：参数必须带 --reasoning off 与 24K 上下文（少一个就正文空/超窗）', async () => {
    let args: readonly string[] = [];
    let opened = 0;
    const status = await ensureLocalWriterService({
      tcpOpen: async () => {
        opened += 1;
        return opened > 1; // 第一次探测端口（未被占用），拉起之后才就绪
      },
      health: okHealth,
      spawnService: (_exe, spawnArgs) => {
        args = spawnArgs;
        return 4321;
      },
      env: writerEnv,
      exists: () => true,
      readyTimeoutMs: 5_000,
      sleep: async () => undefined,
    });
    expect(status.state).toBe('ready');
    expect(status.startedByUs).toBe(true);
    expect(status.pid).toBe(4321);
    expect(args).toContain('--reasoning');
    expect(args[args.indexOf('--reasoning') + 1]).toBe('off');
    expect(args[args.indexOf('-c') + 1]).toBe('24576');
    expect(args[args.indexOf('-m') + 1]).toBe('D:/models/llm/writer.gguf');
    expect(args).toContain('--jinja');
  });

  it('拉起失败（拿不到 pid）→ failed，不冒充可用', async () => {
    const status = await ensureLocalWriterService({
      tcpOpen: never,
      health: okHealth,
      spawnService: () => null,
      env: writerEnv,
      exists: () => true,
    });
    expect(status.state).toBe('failed');
    expect(status.note).toContain('没能拉起');
  });

  it('拉起后一直不就绪 → 超时报 failed，但 startedByUs=true 以便退出时清理', async () => {
    const status = await ensureLocalWriterService({
      tcpOpen: never,
      health: async () => ({ ok: false }),
      spawnService: () => 999,
      env: writerEnv,
      exists: () => true,
      readyTimeoutMs: 0,
      sleep: async () => undefined,
    });
    expect(status.state).toBe('failed');
    expect(status.startedByUs).toBe(true);
    expect(status.pid).toBe(999);
  });

  it('槽位显式给的 exePath/modelPath 优先于环境变量，并按目录配置追加 --cpu-moe', async () => {
    let args: readonly string[] = [];
    let opened = 0;
    const status = await ensureLocalWriterService({
      tcpOpen: async () => {
        opened += 1;
        return opened > 1;
      },
      health: okHealth,
      spawnService: (_exe, spawnArgs) => {
        args = spawnArgs;
        return 5150;
      },
      env: writerEnv,
      exists: () => true,
      exePath: 'E:/llama/llama-server.exe',
      modelPath: 'E:/models/qwen35.gguf',
      ctx: 32_768,
      cpuMoe: true,
      readyTimeoutMs: 1_000,
      sleep: async () => undefined,
    });
    expect(status.state).toBe('ready');
    expect(args[args.indexOf('-m') + 1]).toBe('E:/models/qwen35.gguf');
    expect(args[args.indexOf('-c') + 1]).toBe('32768');
    expect(args).toContain('--cpu-moe');
  });
});

describe('rerankChildEnv（本机重排子进程默认离线）', () => {
  it('干净环境 → 注入离线开关，其它变量原样带过去', () => {
    const env = rerankChildEnv({ PATH: 'C:/x', USERPROFILE: 'C:/Users/ASUS' });
    expect(env.HF_HUB_OFFLINE).toBe('1');
    expect(env.TRANSFORMERS_OFFLINE).toBe('1');
    expect(env.PATH).toBe('C:/x');
    expect(env.USERPROFILE).toBe('C:/Users/ASUS');
  });

  it('用户显式要联网首次下载（NOVEL_HF_ONLINE=1）→ 不注入', () => {
    expect(rerankChildEnv({ NOVEL_HF_ONLINE: '1' }).HF_HUB_OFFLINE).toBeUndefined();
  });

  it('用户自己设过 HF_HUB_OFFLINE → 尊重现值；空串视为没设过', () => {
    expect(rerankChildEnv({ HF_HUB_OFFLINE: '0' }).HF_HUB_OFFLINE).toBe('0');
    expect(rerankChildEnv({ HF_HUB_OFFLINE: '' }).HF_HUB_OFFLINE).toBe('1');
  });
});

describe('本机主笔：显卡 / 内存两种算力', () => {
  const base = { modelPath: 'D:/models/llm/writer.gguf', port: 8137, ctx: 8192 };

  it('显卡模式保留 --device Vulkan0 与显存侧的量化 KV 参数', () => {
    const args = localWriterServerArgs({ ...base });
    expect(args).toContain('--device');
    expect(args).toContain('Vulkan0');
    expect(args).toContain('-fa');
    expect(args).toContain('-ctk');
    expect(args).not.toContain('-ngl');
  });

  it('两种模式都显式带 -n（服务端默认生成上限），覆盖构建默认的 ~1K 截断', () => {
    const gpu = localWriterServerArgs({ ...base });
    const mem = localWriterServerArgs({ ...base, device: 'memory', threads: 4 });
    for (const args of [gpu, mem]) {
      const n = args.indexOf('-n');
      expect(n).toBeGreaterThan(-1);
      expect(args[n + 1]).toBe('8192');
    }
  });

  it('maxPredict 可被调用方覆盖', () => {
    const args = localWriterServerArgs({ ...base, maxPredict: 16384 });
    const n = args.indexOf('-n');
    expect(args[n + 1]).toBe('16384');
  });

  it('内存模式不带任何设备指定、层数压到 0，但仍带 --jinja 与 --reasoning off', () => {
    const args = localWriterServerArgs({ ...base, device: 'memory', threads: 4 });
    expect(args).not.toContain('--device');
    expect(args).not.toContain('Vulkan0');
    expect(args).not.toContain('-fa');
    expect(args).not.toContain('-ctk');
    const ngl = args.indexOf('-ngl');
    expect(ngl).toBeGreaterThan(-1);
    expect(args[ngl + 1]).toBe('0');
    const t = args.indexOf('-t');
    expect(args[t + 1]).toBe('4');
    expect(args).toContain('--jinja');
    const reasoning = args.indexOf('--reasoning');
    expect(args[reasoning + 1]).toBe('off');
  });

  it('禁 Vulkan 后端只在内存模式下注入，显卡模式返回空', () => {
    expect(localWriterDeviceEnv('memory')).toEqual({ GGML_VK_DISABLE: '1' });
    expect(localWriterDeviceEnv('gpu')).toEqual({});
    expect(localWriterDeviceEnv(undefined)).toEqual({});
  });

  it('拉起时把这份环境交给子进程：内存模式确实带上 GGML_VK_DISABLE', async () => {
    const seen: { args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
    // 第一次探测端口是空的（所以要拉起），拉起之后必须变成「已监听」，就绪轮询才会收工。
    let probes = 0;
    const status = await ensureLocalWriterService({
      tcpOpen: async () => {
        probes += 1;
        return probes > 1;
      },
      health: async () => ({ ok: true }),
      spawnService: (_exe, args, env) => {
        seen.push({ args, env });
        return 4321;
      },
      env: { NOVEL_LLAMA_SERVER: 'D:/models/llama-vulkan/llama-server.exe', NOVEL_LLAMA_MODEL: 'D:/models/llm/writer.gguf' },
      exists: () => true,
      device: 'memory',
      threads: 6,
    });
    expect(status.state).toBe('ready');
    expect(status.startedByUs).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.env.GGML_VK_DISABLE).toBe('1');
    expect(seen[0]?.args).toContain('-ngl');
    expect(seen[0]?.args).toContain('6');
  });
});
